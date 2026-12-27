# The bot's own VPC with one public subnet. No NAT: the host takes a public address for outbound traffic only, and its
# security group admits nothing in and lets out HTTPS alone, plus WireGuard to one server where private_link_to names it. DNS (the VPC resolver), the clock (169.254.169.123) and
# instance metadata are link-local and need no rule.

data "aws_availability_zones" "up" {
  state = "available"
}

resource "aws_vpc" "this" {
  cidr_block           = local.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = local.name }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = local.name }
}

resource "aws_subnet" "host" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = local.vpc_cidr
  availability_zone       = sort(data.aws_availability_zones.up.names)[0]
  map_public_ip_on_launch = true
  tags                    = { Name = local.name }
  lifecycle {
    ignore_changes = [availability_zone] # chosen once; the data volume lives in this zone
  }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }
  tags = { Name = local.name }
}

resource "aws_route_table_association" "host" {
  subnet_id      = aws_subnet.host.id
  route_table_id = aws_route_table.public.id
}

resource "aws_security_group" "host" {
  name        = local.name
  description = "Currentbot: no inbound rule; HTTPS out to Slack, Linear, the model router, SSM, S3 and the OS packages"
  vpc_id      = aws_vpc.this.id
}

resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.host.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

# A private link to one server that asks this bot questions. The host dials it, so nothing is let in here; the tunnel
# itself is set up on the two machines, not by this root.
resource "aws_vpc_security_group_egress_rule" "private_link" {
  count             = var.private_link_to == null ? 0 : 1
  security_group_id = aws_security_group.host.id
  description       = "WireGuard to the server that asks this bot questions"
  ip_protocol       = "udp"
  from_port         = 51820
  to_port           = 51820
  cidr_ipv4         = "${var.private_link_to}/32"
}

# Slack's IP allow-list refuses the bot's token from any address it doesn't name, so a replaced host must leave from
# the same one. Releasing the address can't be undone, so a destroy refuses it.
resource "aws_eip" "host" {
  count  = var.fixed_address ? 1 : 0
  domain = "vpc"
  tags   = { Name = local.bot }
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_eip_association" "host" {
  count         = var.fixed_address ? 1 : 0
  allocation_id = aws_eip.host[0].id
  instance_id   = aws_instance.host.id
}
