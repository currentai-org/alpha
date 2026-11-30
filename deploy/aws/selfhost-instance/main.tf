# One host running a self-host preset the way a stranger would: cloud-init clones the release tag, runs
# deploy/setup.sh with the preset's answers (presets/<preset>.env) and `docker compose up -d --wait` on
# deploy/compose.yaml, with Caddy in front for TLS. One workspace-free state per preset: selfhost.sh passes
# the state key (selfhost-dogfood/<preset>.tfstate) at init. The account comes from AWS_PROFILE.

terraform {
  required_version = "~> 1.13" # OpenTofu
  # State holds no secret: the model key and URL are SSM SecureStrings that selfhost.sh writes, and user data
  # names only their parameter paths.
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.33, < 7.0"
    }
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { purpose = "selfhost-dogfood", preset = var.preset, project = "alpha-selfhost" }
  }
}

locals {
  name     = "alpha-selfhost-${var.preset}"
  hostname = "${var.preset}.${var.domain}"
  params   = "/selfhost-dogfood/${var.preset}"
}

data "aws_caller_identity" "this" {}
data "aws_partition" "this" {}

# A stranger's box: Ubuntu 24.04 LTS, where Docker's own apt repository carries Compose v2.
data "aws_ssm_parameter" "ubuntu" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id"
}

data "aws_availability_zones" "up" {
  state = "available"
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
  availability_zone       = sort(data.aws_availability_zones.up.names)[0]
  map_public_ip_on_launch = true
  tags                    = { Name = local.name }
  lifecycle {
    ignore_changes = [availability_zone]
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

# HTTPS for visitors and HTTP for the certificate challenge (Caddy redirects the rest). No SSH: SSM only.
resource "aws_security_group" "host" {
  name        = local.name
  description = "Self-host dogfood host: 80 and 443 in, SSM from the inside"
  vpc_id      = aws_vpc.this.id
}

resource "aws_vpc_security_group_ingress_rule" "web" {
  for_each          = toset(["80", "443"])
  security_group_id = aws_security_group.host.id
  ip_protocol       = "tcp"
  from_port         = tonumber(each.key)
  to_port           = tonumber(each.key)
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.host.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_iam_role" "host" {
  name = local.name
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

# The SSM agent's own calls, without AmazonSSMManagedInstanceCore's ssm:GetParameter on every parameter, and
# read access to this preset's parameters only.
resource "aws_iam_role_policy" "host" {
  name = local.name
  role = aws_iam_role.host.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Resource = "*"
        Action = [
          "ssm:UpdateInstanceInformation",
          "ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel",
          "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel",
          "ec2messages:AcknowledgeMessage", "ec2messages:DeleteMessage", "ec2messages:FailMessage",
          "ec2messages:GetEndpoint", "ec2messages:GetMessages", "ec2messages:SendReply",
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:GetParameters"]
        Resource = "arn:${data.aws_partition.this.partition}:ssm:${var.region}:${data.aws_caller_identity.this.account_id}:parameter${local.params}/*"
      },
      {
        Effect    = "Allow"
        Action    = ["kms:Decrypt"]
        Resource  = "*"
        Condition = { StringEquals = { "kms:ViaService" = ["ssm.${var.region}.amazonaws.com"] } }
      },
    ]
  })
}

resource "aws_iam_instance_profile" "host" {
  name = local.name
  role = aws_iam_role.host.name
}

resource "aws_instance" "host" {
  ami                    = data.aws_ssm_parameter.ubuntu.insecure_value
  instance_type          = var.instance_type
  subnet_id              = aws_subnet.host.id
  vpc_security_group_ids = [aws_security_group.host.id]
  iam_instance_profile   = aws_iam_instance_profile.host.name

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = var.disk_gb
    encrypted   = true
  }

  # A new tag or preset answer is a new host, built the way a stranger would build it.
  user_data_replace_on_change = true
  user_data = templatefile("${path.module}/cloud-init.sh.tftpl", {
    region      = var.region
    tag         = var.tag
    image       = var.image
    caddy_image = var.caddy_image
    hostname    = local.hostname
    daily_cap   = var.daily_request_cap
    channel     = var.update_channel
    params      = local.params
    answers     = file("${path.module}/presets/${var.preset}.env")
  })

  tags = { Name = local.name }

  lifecycle {
    ignore_changes = [ami] # a newer Ubuntu image is a deliberate -replace, not every plan's
  }
}

# The DNS record survives a rebuild.
resource "aws_eip" "host" {
  domain   = "vpc"
  instance = aws_instance.host.id
  tags     = { Name = local.name }
}
