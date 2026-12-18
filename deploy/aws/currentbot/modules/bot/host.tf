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

# The bot's own parameters (each secret and config), by exact ARN, and its own images, nothing else. The container cannot use these
# credentials: the metadata hop limit is 1, so nothing on Docker's bridge reaches the metadata service.
resource "aws_iam_role_policy" "host" {
  name = "${local.name}-host"
  role = aws_iam_role.host.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = [for k in concat(local.secrets, ["config"]) : "${local.parameter_arn}/${k}"]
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
        Resource = ["${aws_s3_bucket.images.arn}/images/*", "${aws_s3_bucket.images.arn}/pinned/*"]
      },
    ]
  })
}

resource "aws_iam_instance_profile" "host" {
  name = "${local.name}-host"
  role = aws_iam_role.host.name
}

# The secrets' own key. Under the account's default SSM key, any role allowed ssm:GetParameter on every parameter
# (AmazonSSMManagedInstanceCore grants that) could read them, so this key's policy refuses Decrypt to every principal
# but this host's role, administrators included: no operator step reads a secret back, and OpenTofu never reads the
# parameters. It refuses the other ways to the plaintext as well: re-encrypting a parameter's ciphertext under a key
# the caller controls (ReEncryptFrom, and ReEncryptTo for good measure), and a grant, which could hand Decrypt to
# anyone. Encrypt and GenerateDataKey, which release.sh's put-parameter uses, stay open. The account's root keeps
# kms:* on the key, so an administrator can still rewrite this policy: that is the break-glass, and it leaves a
# PutKeyPolicy event in CloudTrail.
#
# On dev, var.extra_decryptors may name other roles that read a parameter through SSM: they may Decrypt only via SSM,
# and re-encrypting and grants stay the host's alone. With the list empty, as on prd, the policy is the single deny
# above, unchanged.
locals {
  key_admin = {
    Sid       = "AccountAdministers"
    Effect    = "Allow"
    Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:root" }
    Action    = "kms:*"
    Resource  = "*"
  }
  host_only = [{
    Sid       = "OnlyTheHostDecrypts"
    Effect    = "Deny"
    Principal = { AWS = "*" }
    Action    = ["kms:Decrypt", "kms:ReEncryptFrom", "kms:ReEncryptTo", "kms:CreateGrant"]
    Resource  = "*"
    Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.host.arn } }
  }]
  host_and_extra = [
    {
      Sid       = "OnlyTheHostReEncryptsOrGrants"
      Effect    = "Deny"
      Principal = { AWS = "*" }
      Action    = ["kms:ReEncryptFrom", "kms:ReEncryptTo", "kms:CreateGrant"]
      Resource  = "*"
      Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.host.arn } }
    },
    {
      # A negated operator with several values refuses a principal that matches none of them.
      Sid       = "OnlyTheHostAndNamedRolesDecrypt"
      Effect    = "Deny"
      Principal = { AWS = "*" }
      Action    = "kms:Decrypt"
      Resource  = "*"
      Condition = { ArnNotEquals = { "aws:PrincipalArn" = concat([aws_iam_role.host.arn], var.extra_decryptors) } }
    },
    {
      Sid       = "NamedRolesDecryptOnlyThroughSSM"
      Effect    = "Deny"
      Principal = { AWS = "*" }
      Action    = "kms:Decrypt"
      Resource  = "*"
      Condition = {
        ArnEquals       = { "aws:PrincipalArn" = var.extra_decryptors }
        StringNotEquals = { "kms:ViaService" = "ssm.${var.region}.amazonaws.com" }
      }
    },
  ]
}

resource "aws_kms_key" "secrets" {
  description         = length(var.extra_decryptors) == 0 ? "${local.name} secrets: only ${local.name}-host may decrypt" : "${local.name} secrets: only ${local.name}-host and named roles, through SSM, may decrypt"
  enable_key_rotation = true
  policy = (length(var.extra_decryptors) == 0
    ? jsonencode({ Version = "2012-10-17", Statement = concat([local.key_admin], local.host_only) })
    : jsonencode({ Version = "2012-10-17", Statement = concat([local.key_admin], local.host_and_extra) })
  )
}

resource "aws_kms_alias" "secrets" {
  name          = "alias/${local.name}-secrets"
  target_key_id = aws_kms_key.secrets.key_id
}

# No aws_ssm_parameter here. The provider's Read decrypts a SecureString parameter on every refresh and saves the
# value in state, whatever ignore_changes says, and only the host may decrypt (above). release.sh writes the
# parameters; the host's policy names them by ARN (local.parameter_arn).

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
  # pinned/ holds the image the host runs and the one before it (release.sh, pins.sh), tagged currentbot:keep=current
  # and previous, which never expire, so a rollback outlives images/. A third release retags the oldest keep=none.
  rule {
    id     = "expire-unpinned-images"
    status = "Enabled"
    filter {
      and {
        prefix = "pinned/"
        tags   = { "currentbot:keep" = "none" }
      }
    }
    expiration {
      days = 1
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
  depends_on = [aws_iam_role_policy.ssm_agent, aws_iam_role_policy.host, aws_iam_role_policy.observe]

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
    region       = var.region
    bucket       = aws_s3_bucket.images.id
    prefix       = local.prefix
    bot          = local.bot
    secrets      = join(" ", local.secrets)
    optional     = join(" ", local.optional)
    data_vol     = replace(aws_ebs_volume.data.id, "-", "")
    log_group    = aws_cloudwatch_log_group.bot.name
    heartbeat_ns = local.heartbeat_ns
  })

  # release.sh finds the host by project and Name, and reads the bucket and key it needs from these tags, so a
  # release needs no OpenTofu state.
  tags = {
    Name                       = local.bot
    env                        = var.env
    "currentbot:images-bucket" = aws_s3_bucket.images.id
    "currentbot:secrets-key"   = aws_kms_alias.secrets.name
  }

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
  # A volume seeded from a snapshot (split-shared-host.sh gives dev the old shared host's files this way). The seed
  # matters only at creation, so a later plan without it keeps the volume.
  snapshot_id = var.data_snapshot
  tags        = { Name = "${local.name}-data", (local.snapshot_tag) = "daily" }
  lifecycle {
    prevent_destroy = true
    ignore_changes  = [snapshot_id]
  }
}

resource "aws_volume_attachment" "data" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.data.id
  instance_id                    = aws_instance.host.id
  stop_instance_before_detaching = true
}
