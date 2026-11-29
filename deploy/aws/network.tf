# The stack's own VPC: one public subnet for the host, two private ones for the database (RDS needs two zones).
# No NAT: the host takes a public address for outbound traffic only (the image registry, the model provider), and
# its security group admits nothing from the internet. Shell access is SSM.

data "aws_availability_zones" "up" {
  state = "available"
}

locals {
  zones = slice(sort(data.aws_availability_zones.up.names), 0, 2)
}

resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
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
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, 0)
  availability_zone       = local.zones[0]
  map_public_ip_on_launch = true
  tags                    = { Name = "${local.name}-host" }
  lifecycle {
    ignore_changes = [availability_zone] # chosen once; moving it would replace the host
  }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }
  tags = { Name = "${local.name}-public" }
}

resource "aws_route_table_association" "host" {
  subnet_id      = aws_subnet.host.id
  route_table_id = aws_route_table.public.id
}

# The database subnets keep the VPC's main route table, which has no route out.
resource "aws_subnet" "db" {
  count             = local.rds ? 2 : 0
  vpc_id            = aws_vpc.this.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, 10 + count.index)
  availability_zone = local.zones[count.index]
  tags              = { Name = "${local.name}-db-${count.index}" }
  lifecycle {
    ignore_changes = [availability_zone]
  }
}

resource "aws_security_group" "host" {
  name        = "${local.name}-host"
  description = "The web host: no inbound rule; SSM reaches it from the inside"
  vpc_id      = aws_vpc.this.id
}

resource "aws_vpc_security_group_egress_rule" "host" {
  security_group_id = aws_security_group.host.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_security_group" "db" {
  count       = local.rds ? 1 : 0
  name        = "${local.name}-db"
  description = "Postgres: 5432 from the web host only"
  vpc_id      = aws_vpc.this.id
}

resource "aws_vpc_security_group_ingress_rule" "db_from_host" {
  count                        = local.rds ? 1 : 0
  security_group_id            = aws_security_group.db[0].id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.host.id
}

moved {
  from = aws_security_group.db
  to   = aws_security_group.db[0]
}

moved {
  from = aws_vpc_security_group_ingress_rule.db_from_host
  to   = aws_vpc_security_group_ingress_rule.db_from_host[0]
}
