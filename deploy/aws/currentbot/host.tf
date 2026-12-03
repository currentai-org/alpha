# One host running the bot's container (host-setup.sh.tftpl). It never builds an image: release.sh uploads one to the
# bucket below and the host loads it, so the host needs no route to Docker Hub or Debian's plain-HTTP mirrors. Shell
# access is SSM only: no SSH port, no key pair.

data "aws_ssm_parameter" "al2023" {
  count = var.ami == "" ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

locals {
  ami = var.ami != "" ? var.ami : one(data.aws_ssm_parameter.al2023[*].insecure_value)
}

resource "aws_iam_role" "host" {
  name                 = "${local.name}-host"
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

# What the SSM agent needs for Run Command (release.sh) and Session Manager. Not the AmazonSSMManagedInstanceCore
# managed policy, which also grants ssm:GetParameter on every parameter in the account.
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

# The bot's own twelve parameters and its own images, nothing else. The container cannot use these credentials: the
# metadata hop limit is 1, so nothing on Docker's bridge reaches the metadata service.
resource "aws_iam_role_policy" "host" {
  name = "${local.name}-host"
  role = aws_iam_role.host.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = concat([for p in aws_ssm_parameter.secret : p.arn], [aws_ssm_parameter.config.arn])
      },
      {
        Effect    = "Allow"
        Action    = ["kms:Decrypt"]
        Resource  = aws_kms_key.secrets.arn
        Condition = { StringEquals = { "kms:ViaService" = "ssm.${var.region}.amazonaws.com" } }
      },
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.images.arn}/images/*"
      },
    ]
  })
}

resource "aws_iam_instance_profile" "host" {
  name = "${local.name}-host"
  role = aws_iam_role.host.name
}

# The eleven secrets' own key. Under the account's default SSM key, any role allowed ssm:GetParameter on every parameter
# (AmazonSSMManagedInstanceCore grants that) could read them, so this key's policy refuses Decrypt to every principal
# but this host's role and the account's administrators, who could rewrite this policy anyway and need Decrypt for
# OpenTofu to refresh the parameters. It refuses the other ways to the plaintext as well: re-encrypting a parameter's
# ciphertext under a key the caller controls (ReEncryptFrom, and ReEncryptTo for good measure), and a grant, which
# could hand Decrypt to anyone. Encrypt and GenerateDataKey, which release.sh's put-parameter uses, stay open.
resource "aws_kms_key" "secrets" {
  description         = "${local.name} secrets: only ${local.name}-host may decrypt"
  enable_key_rotation = true
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AccountAdministers"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:root" }
        Action    = "kms:*"
        Resource  = "*"
      },
      {
        Sid       = "OnlyTheHostDecrypts"
        Effect    = "Deny"
        Principal = { AWS = "*" }
        Action    = ["kms:Decrypt", "kms:ReEncryptFrom", "kms:ReEncryptTo", "kms:CreateGrant"]
        Resource  = "*"
        Condition = { ArnNotLike = { "aws:PrincipalArn" = [aws_iam_role.host.arn, local.admin_role_arn] } }
      },
    ]
  })
}

resource "aws_kms_alias" "secrets" {
  name          = "alias/${local.name}-secrets"
  target_key_id = aws_kms_key.secrets.key_id
}

# Created holding "unset" so their ARNs exist for the policy above; release.sh writes the real values as new
# versions, which this root ignores, so no value is in state or in user data.
resource "aws_ssm_parameter" "secret" {
  for_each = toset(local.secrets)
  name     = "${local.prefix}/${each.key}"
  type     = "SecureString"
  key_id   = aws_kms_alias.secrets.name
  value    = "unset"
  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ssm_parameter" "config" {
  name  = "${local.prefix}/config"
  type  = "String"
  value = "# KEY=VALUE lines, written by release.sh"
  lifecycle {
    ignore_changes = [value]
  }
}

# Images release.sh uploads. Rebuildable from the bot's repository, so a destroy empties it. The bucket only carries an
# image to the host: currentbot-release loads it into the host's own Docker storage, and every later start (a restart,
# a reboot, EC2's recovery) runs that local copy and never reads the bucket. So each upload is kept 3 days. Only a new
# host needs the bucket again, and every release.sh release uploads the image afresh, with the sha256 the host checks.
resource "aws_s3_bucket" "images" {
  bucket_prefix = "${local.name}-images-"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "images" {
  bucket                  = aws_s3_bucket.images.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "images" {
  bucket = aws_s3_bucket.images.id
  rule {
    id     = "expire-old-images"
    status = "Enabled"
    filter {
      prefix = "images/"
    }
    expiration {
      days = 3
    }
  }
}

resource "aws_instance" "host" {
  ami                    = local.ami
  instance_type          = var.instance_type
  subnet_id              = aws_subnet.host.id
  vpc_security_group_ids = [aws_security_group.host.id]
  iam_instance_profile   = aws_iam_instance_profile.host.name
  # The SSM agent starts seconds after boot; with its role's policies not yet written it registers nowhere.
  depends_on = [aws_iam_role_policy.ssm_agent, aws_iam_role_policy.host]

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  # A failed underlying host is recovered onto new hardware with the same instance and volume, by EC2 itself.
  maintenance_options {
    auto_recovery = "default"
  }

  # The stack's tags on the root volume, set here rather than left to the provider's default tags, and not through
  # volume_tags, which would also rewrite the data volume's own tags.
  root_block_device {
    volume_type = "gp3"
    volume_size = 20
    encrypted   = true
    tags        = merge(local.tags, { Name = "${local.name}-root" })
  }

  user_data = templatefile("${path.module}/host-setup.sh.tftpl", {
    region   = var.region
    bucket   = aws_s3_bucket.images.id
    prefix   = local.prefix
    secrets  = join(" ", local.secrets)
    data_vol = replace(aws_ebs_volume.data.id, "-", "")
  })

  tags = { Name = local.name }

  lifecycle {
    # A new host is a deliberate -replace (README, Replacing the host), never a drift a plan quietly acts on.
    ignore_changes = [ami, user_data]
  }
}

# HERMES_HOME: it outlives a host replacement, and a destroy refuses it. Its snapshot tag is what the snapshot policy
# (snapshots.tf) targets; nothing else in the account carries it.
resource "aws_ebs_volume" "data" {
  availability_zone = aws_subnet.host.availability_zone
  size              = var.data_gb
  type              = "gp3"
  encrypted         = true
  tags              = { Name = "${local.name}-data", (local.snapshot_tag) = "daily" }
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_volume_attachment" "data" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.data.id
  instance_id                    = aws_instance.host.id
  stop_instance_before_detaching = true
}
