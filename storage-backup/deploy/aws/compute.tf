# One small host per stack, in a VPC of its own with no inbound rule at all. Its systemd timer runs the job's
# container once a day (host-setup.sh.tftpl); deploy.sh uploads source and the host builds the image, as the agent
# hosts do. Shell access is SSM only.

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

# A public subnet with no NAT: the host takes a public address for outbound traffic only (Hugging Face, the alert
# webhook, Docker Hub and npm at build). S3 traffic, the snapshots themselves, goes through the gateway endpoint below.
resource "aws_subnet" "this" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = var.vpc_cidr
  map_public_ip_on_launch = true
  tags                    = { Name = local.name }
}

resource "aws_route_table" "this" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = local.name }
}

resource "aws_route" "internet" {
  route_table_id         = aws_route_table.this.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_route_table_association" "this" {
  subnet_id      = aws_subnet.this.id
  route_table_id = aws_route_table.this.id
}

# Free, and keeps the snapshot PUTs on AWS's network rather than the host's public address.
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.this.id
  service_name      = "com.amazonaws.${var.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.this.id]
  tags              = { Name = local.name }
}

resource "aws_security_group" "host" {
  name        = local.name
  description = "The backup host: no inbound at all; outbound for Hugging Face, S3 and the alert webhook"
  vpc_id      = aws_vpc.this.id
}

resource "aws_vpc_security_group_egress_rule" "host" {
  security_group_id = aws_security_group.host.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

data "aws_ec2_instance_type" "host" {
  instance_type = var.instance_type
}

data "aws_ssm_parameter" "al2023" {
  count = var.ami == "" ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-${local.arch}"
}

locals {
  arch = contains(data.aws_ec2_instance_type.host.supported_architectures, "arm64") ? "arm64" : "x86_64"
  ami  = var.ami != "" ? var.ami : one(data.aws_ssm_parameter.al2023[*].insecure_value)
}

# Source tarballs deploy.sh uploads, one per deployed commit. The host reads them; nothing else does.
resource "aws_s3_bucket" "source" {
  bucket        = "${local.name}-source-${data.aws_caller_identity.this.account_id}"
  force_destroy = true # rebuildable from git
}

resource "aws_s3_bucket_public_access_block" "source" {
  bucket                  = aws_s3_bucket.source.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "source" {
  bucket = aws_s3_bucket.source.id
  rule {
    id     = "expire-old-source"
    status = "Enabled"
    filter {}
    expiration {
      days = 30
    }
  }
}

resource "aws_iam_role" "host" {
  name                 = local.name
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

# What the SSM agent needs for Run Command (deploy.sh's releases) and Session Manager, and nothing more. Not the
# AmazonSSMManagedInstanceCore managed policy: it also grants ssm:GetParameter(s) on every parameter in the account.
resource "aws_iam_role_policy" "ssm_agent" {
  name = "${local.name}-ssm-agent"
  role = aws_iam_role.host.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Resource = "*"
      Action = [
        "ssm:UpdateInstanceInformation",
        "ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel",
        "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel",
        "ec2messages:AcknowledgeMessage", "ec2messages:DeleteMessage", "ec2messages:FailMessage",
        "ec2messages:GetEndpoint", "ec2messages:GetMessages", "ec2messages:SendReply",
      ]
    }]
  })
}

# The host reads its env parameter and the source tarballs, and the job's container writes snapshots with this role's
# short-lived credentials: PutObject under snapshots/ only, never list, read or delete. The bucket policy refuses a
# PutObject that could replace an existing key (bucket.tf). The container reaches the role through IMDSv2 (hop limit
# 2, one hop for Docker's bridge), so it also holds the release rights above: reading its own env, which it is
# already given, and the source tarballs, which are public code.
resource "aws_iam_role_policy" "host" {
  name = "${local.name}-release"
  role = aws_iam_role.host.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.this.account_id}:parameter${local.env_param}"
      },
      {
        Effect    = "Allow"
        Action    = ["kms:Decrypt"]
        Resource  = "*"
        Condition = { StringEquals = { "kms:ViaService" = "ssm.${var.region}.amazonaws.com" } }
      },
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.source.arn}/src/*"
      },
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = "${aws_s3_bucket.backup.arn}/snapshots/*"
      },
    ]
  })
}

resource "aws_iam_instance_profile" "host" {
  name = local.name
  role = aws_iam_role.host.name
}

resource "aws_instance" "host" {
  ami                    = local.ami
  instance_type          = var.instance_type
  subnet_id              = aws_subnet.this.id
  vpc_security_group_ids = [aws_security_group.host.id]
  iam_instance_profile   = aws_iam_instance_profile.host.name

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2 # the job's container reaches the role through Docker's bridge
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 16
    encrypted   = true
  }

  user_data = templatefile("${path.module}/host-setup.sh.tftpl", {
    region    = var.region
    bucket    = aws_s3_bucket.source.id
    env_param = local.env_param
    schedule  = var.schedule
  })

  tags = { Name = local.name }

  lifecycle {
    # A host change is a new instance on purpose (README, Changing the host), never a drift an apply quietly acts on.
    ignore_changes = [ami, user_data]
  }
}
