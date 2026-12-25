# One host running the web container from the published image (host-setup.sh.tftpl). It pulls the image; it never
# builds one. Shell access is SSM only: no SSH port, no key pair.

data "aws_ssm_parameter" "al2023" {
  count = var.ami == "" ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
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

# What the SSM agent needs for Run Command (stack.sh's release and checks) and Session Manager. Not the
# AmazonSSMManagedInstanceCore managed policy, which also grants ssm:GetParameter on every parameter in the account.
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

# The app's env parameter, and its database password and files bucket when this stack holds them; nothing else. The container uses these
# credentials for S3 (the metadata hop limit is 2 so it can reach them), so it can also read the env parameter and
# the password, both of which it is already given.
resource "aws_iam_role_policy" "host" {
  name = "${local.name}-app"
  role = aws_iam_role.host.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Effect   = "Allow"
          Action   = ["secretsmanager:GetSecretValue"]
          Resource = aws_secretsmanager_secret.env.arn
        },
        {
          Effect    = "Allow"
          Action    = ["kms:Decrypt"]
          Resource  = "*"
          Condition = { StringEquals = { "kms:ViaService" = ["secretsmanager.${var.region}.amazonaws.com"] } }
        },
      ],
      # The custodial keys, with the calls and the context condition custodial-kms gives the app's Vercel role.
      length(var.custodial_key_arns) > 0 ? [{
        Effect   = "Allow"
        Action   = ["kms:Encrypt", "kms:Decrypt", "kms:ReEncryptFrom", "kms:ReEncryptTo"]
        Resource = var.custodial_key_arns
        Condition = {
          Null                        = { "kms:EncryptionContext:alpha-custodial-owner" = "false" }
          "ForAllValues:StringEquals" = { "kms:EncryptionContextKeys" = ["alpha-custodial-owner"] }
        }
      }] : [],
      local.rds ? [{
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = aws_db_instance.this[0].master_user_secret[0].secret_arn
      }] : [],
      local.s3 ? [
        {
          Effect   = "Allow"
          Action   = ["s3:ListBucket"]
          Resource = aws_s3_bucket.files[0].arn
        },
        {
          Effect   = "Allow"
          Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
          Resource = "${aws_s3_bucket.files[0].arn}/*"
        },
      ] : [],
    )
  })
}

# The app's env. Secrets Manager rather than an SSM parameter because a hosted deployment's whole config is
# over 8 KB, past SSM's largest tier. This resource is the container only: stack.sh env writes each value as a
# new version, so no value is in state or in user data.
resource "aws_secretsmanager_secret" "env" {
  name                    = "${local.name}/env"
  description             = "Alpha's env for ${local.name}, written by deploy/aws/stack.sh env"
  recovery_window_in_days = var.disposable ? 0 : 7
}

resource "aws_iam_instance_profile" "host" {
  name = "${local.name}-host"
  role = aws_iam_role.host.name
}

resource "aws_instance" "host" {
  ami                    = local.ami
  instance_type          = var.instance_type
  subnet_id              = aws_subnet.host.id
  vpc_security_group_ids = [aws_security_group.host.id]
  iam_instance_profile   = aws_iam_instance_profile.host.name

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 30
    encrypted   = true
  }

  # cloud-init runs user data on first boot only, so a changed setup needs a new host. The host keeps nothing:
  # its env is in SSM, the database and files are elsewhere, and release re-pulls the image.
  user_data_replace_on_change = true
  user_data = templatefile("${path.module}/host-setup.sh.tftpl", {
    region     = var.region
    env_secret = aws_secretsmanager_secret.env.arn
    db_host    = local.rds ? aws_db_instance.this[0].address : ""
    db_secret  = local.rds ? aws_db_instance.this[0].master_user_secret[0].secret_arn : ""
    bucket     = local.s3 ? aws_s3_bucket.files[0].id : ""
    role       = var.role
    image_repo = var.image_repo
  })

  tags = { Name = "${local.name}-host" }

  lifecycle {
    ignore_changes = [ami] # a new Amazon Linux image is a deliberate replacement (-replace), not every plan's
  }
}
