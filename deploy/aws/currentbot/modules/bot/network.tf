# The bot's own VPC with one public subnet. No NAT: the host takes a public address for outbound traffic only, and its
# security group admits nothing in and lets out HTTPS alone. DNS (the VPC resolver), the clock (169.254.169.123) and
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
