# The document and the role that release Currentbot to production from GitHub Actions (README.md beside this file). It has
# its own state, so applying it never plans the bots' own stack (..).

terraform {
  required_version = "~> 1.13" # OpenTofu: the lock file's providers are registry.opentofu.org's
  backend "s3" {
    key          = "currentbot-prd-release/terraform.tfstate"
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
    tags = { project = "currentbot", env = "prd" }
  }
}

data "aws_caller_identity" "me" {}

# One per account and already there: other roles use it too, so this stack only reads it.
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

locals {
  name   = "currentbot-prd-release"
  github = "token.actions.githubusercontent.com"
}

# The one thing the role can do on the host. It runs switch.sh as root with an argument that can only be a digest. The
# script goes over in base64 because Systems Manager would read docker's {{ }} as parameters.
resource "aws_ssm_document" "release" {
  name            = local.name
  document_type   = "Command"
  document_format = "JSON"
  content = jsonencode({
    schemaVersion = "2.2"
    description   = "Puts one image of Currentbot on the production bot by digest, watches it, and goes back by itself"
    parameters = {
      digest = {
        type           = "String"
        description    = "sha256:<64 hex>, of an image in ghcr.io/currentai-org/currentbot"
        allowedPattern = "^sha256:[0-9a-f]{64}$"
      }
    }
    mainSteps = [{
      action = "aws:runShellScript"
      name   = "release"
      inputs = {
        timeoutSeconds = "3000" # 3 minutes to start, 3 to go back, 35 of watching
        runCommand = [
          "echo ${base64encode(file("${path.module}/switch.sh"))} | base64 -d > /run/currentbot-prd-switch.sh",
          "bash /run/currentbot-prd-switch.sh '{{ digest }}'",
        ]
      }
    }]
  })
}

resource "aws_iam_role" "release" {
  name                 = local.name
  description          = "Releases Currentbot to production from GitHub Actions"
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = data.aws_iam_openid_connect_provider.github.arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      # One workflow file, as it is on main. The branch alone is not enough: other workflows of the repository run on
      # main with a token of their own, the coding agent's among them. The subject carries the owner's and the
      # repository's ids, which a renamed or re-created repository does not get.
      # AWS lists job_workflow_ref among the claims it checks for GitHub:
      # https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html#condition-keys-wif
      Condition = {
        StringEquals = {
          "${local.github}:aud"              = "sts.amazonaws.com"
          "${local.github}:sub"              = "${var.github_subject_prefix}:ref:refs/heads/main"
          "${local.github}:job_workflow_ref" = "${var.github_repository}/.github/workflows/release-prd.yml@refs/heads/main"
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "release" {
  name = "release"
  role = aws_iam_role.release.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "OnTheProductionHost"
        Effect    = "Allow"
        Action    = "ssm:SendCommand"
        Resource  = "arn:aws:ec2:${var.region}:${data.aws_caller_identity.me.account_id}:instance/*"
        Condition = { StringEquals = { "aws:ResourceTag/project" = "currentbot", "aws:ResourceTag/Name" = "currentbot-prd" } }
      },
      {
        Sid      = "ThisDocumentAlone"
        Effect   = "Allow"
        Action   = "ssm:SendCommand"
        Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.me.account_id}:document/${local.name}"
      },
      {
        # Neither call can be limited to one host. A command's result needs its id, and this role may not list ids.
        Sid      = "FindTheHostAndReadResults"
        Effect   = "Allow"
        Action   = ["ec2:DescribeInstances", "ssm:GetCommandInvocation"]
        Resource = "*"
      },
    ]
  })
}

output "role_arn" {
  value = aws_iam_role.release.arn
}
