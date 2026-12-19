# Cross-account / inter-region VPC peering acceptance for one or two external cluster VPCs
# (e.g. production and staging clusters sharing a single production E2B host).
#
# AWS forbids auto_accept = true across accounts or regions, so each EKS environment's Terraform requests its
# peering first and passes the resulting pcx-... ID and VPC CIDR here. Inter-region VPC peering is automatically
# AES-256 bulk-encrypted on the AWS global backbone, so E2B's plain-HTTP :3000/:3002 ports never face the internet.

locals {
  peers = merge(
    var.peer_connection_id != "" ? {
      primary = {
        connection_id = var.peer_connection_id
        vpc_cidr      = var.peer_vpc_cidr
      }
    } : {},
    var.secondary_peer_connection_id != "" ? {
      secondary = {
        connection_id = var.secondary_peer_connection_id
        vpc_cidr      = var.secondary_peer_vpc_cidr
      }
    } : {},
  )
}

resource "terraform_data" "peer_inputs_paired" {
  lifecycle {
    precondition {
      condition     = (var.peer_connection_id == "") == (var.peer_vpc_cidr == "")
      error_message = "peer_connection_id and peer_vpc_cidr must either both be set or both be empty."
    }
    precondition {
      condition     = (var.secondary_peer_connection_id == "") == (var.secondary_peer_vpc_cidr == "")
      error_message = "secondary_peer_connection_id and secondary_peer_vpc_cidr must either both be set or both be empty."
    }
  }
}

data "aws_vpc" "e2b" {
  id = data.aws_security_group.e2b.vpc_id
}

data "aws_subnet" "e2b" {
  vpc_id = data.aws_security_group.e2b.vpc_id
  tags   = { Name = local.name }
}

data "aws_route_table" "e2b" {
  subnet_id = data.aws_subnet.e2b.id
}

data "aws_eip" "e2b" {
  tags       = { Name = local.name }
  depends_on = [module.e2b]
}

resource "aws_vpc_peering_connection_accepter" "peer" {
  for_each                  = local.peers
  vpc_peering_connection_id = each.value.connection_id
  auto_accept               = true
  tags                      = { Name = "${local.name}-peer-${each.key}" }

  depends_on = [terraform_data.peer_inputs_paired]
}

resource "aws_vpc_peering_connection_options" "peer" {
  for_each                  = local.peers
  vpc_peering_connection_id = aws_vpc_peering_connection_accepter.peer[each.key].id

  accepter {
    allow_remote_vpc_dns_resolution = true
  }
}

resource "aws_route" "to_peer" {
  for_each                  = local.peers
  route_table_id            = data.aws_route_table.e2b.id
  destination_cidr_block    = each.value.vpc_cidr
  vpc_peering_connection_id = aws_vpc_peering_connection_accepter.peer[each.key].id
}

# Inter-region VPC peering cannot reference a peer security group ID, so ingress is scoped to each peered VPC CIDR.
# host-config.sh independently blocks sandbox guests from private RFC1918 ranges (POTLUCK_GUEST).
resource "aws_vpc_security_group_ingress_rule" "peer_api" {
  for_each          = local.peers
  security_group_id = data.aws_security_group.e2b.id
  description       = "Peered ${each.key} EKS VPC to E2B API"
  ip_protocol       = "tcp"
  from_port         = 3000
  to_port           = 3000
  cidr_ipv4         = each.value.vpc_cidr
}

resource "aws_vpc_security_group_ingress_rule" "peer_sandbox" {
  for_each          = local.peers
  security_group_id = data.aws_security_group.e2b.id
  description       = "Peered ${each.key} EKS VPC to E2B sandbox proxy"
  ip_protocol       = "tcp"
  from_port         = 3002
  to_port           = 3002
  cidr_ipv4         = each.value.vpc_cidr
}
