# Optional OIDC roles for .github/workflows/e2b-infra-deploy.yml (manual Terraform plan/apply/destroy of ../).
# Disabled by default so existing ci-role deployments and negative-trust rehearsals do not change unless opted in.
#
# Intended for a dedicated E2B AWS account (isolated from EKS, RDS, Secrets Manager, backups and custodial KMS) and
# gated by protected GitHub Environments (e2b-develop, e2b-production) with required human reviewers.
#
# IMPORTANT: deploy/aws/standup/step0-state.sh denies s3:GetObject on e2b/* to every principal not listed in
# ADMIN_ROLE_PATTERNS. After creating these roles, re-run step0-state.sh with these role ARNs included in
# ADMIN_ROLE_PATTERNS so the workflow can read and lock Terraform state.

variable "enable_infra_deploy_roles" {
  description = "Create OIDC IAM roles for manual Terraform execution of agent-service/deploy/aws/e2b/ via GitHub Actions."
  type        = bool
  default     = false
}

variable "infra_deploy_role_prefix" {
  description = "Names the E2B infra OpenTofu roles (<prefix>-<stack>)."
  type        = string
  default     = "alpha-e2b-infra"
}

variable "infra_deploy_workflow" {
  description = "Workflow path trusted to assume the E2B infra OpenTofu roles, without the @ref."
  type        = string
  default     = "currentai-org/alpha/.github/workflows/e2b-infra-deploy.yml"
}

variable "state_kms_key_arn" {
  description = "Optional ARN of the alias/tofu-state KMS key used by OpenTofu state/plan encryption. Empty scopes KMS permissions to any key in this account/region."
  type        = string
  default     = ""
}

locals {
  all_e2b_infra_stacks = {
    develop = {
      role_name         = "${var.infra_deploy_role_prefix}-develop"
      alpha_environment = "e2b-develop"
      alpha_refs        = ["refs/heads/main"]
      state_patterns    = ["e2b/*", "env:/develop*/e2b/*"]
    }
    production = {
      role_name         = "${var.infra_deploy_role_prefix}-production"
      alpha_environment = "e2b-production"
      alpha_refs        = ["refs/heads/main", "refs/tags/v*"]
      state_patterns    = ["env:/production*/e2b/*"]
    }
  }
  e2b_infra_stacks = var.enable_infra_deploy_roles ? {
    for k, v in local.all_e2b_infra_stacks : k => v if contains(var.stacks, k)
  } : {}
}

data "aws_iam_policy_document" "e2b_infra_trust" {
  for_each = local.e2b_infra_stacks

  statement {
    sid     = "AlphaE2bInfra"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.oidc_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = var.use_github_environments ? "StringEquals" : "StringLike"
      variable = "token.actions.githubusercontent.com:sub"
      values = (
        var.use_github_environments
        ? ["${var.alpha.subject_prefix}:environment:${coalesce(var.alpha.environment, each.value.alpha_environment)}"]
        : [for r in coalesce(var.alpha.refs, each.value.alpha_refs) : "${var.alpha.subject_prefix}:ref:${r}"]
      )
    }
    condition {
      test     = "StringLike"
      variable = "token.actions.githubusercontent.com:job_workflow_ref"
      values   = [for r in coalesce(var.alpha.refs, each.value.alpha_refs) : "${var.infra_deploy_workflow}@${r}"]
    }
  }
}

resource "aws_iam_role" "e2b_infra" {
  for_each             = local.e2b_infra_stacks
  name                 = each.value.role_name
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  description          = "e2b-infra-deploy.yml runs manual OpenTofu plan/apply/destroy for the ${each.key} E2B stack"
  assume_role_policy   = data.aws_iam_policy_document.e2b_infra_trust[each.key].json
  max_session_duration = 3600
  tags                 = { project = "agent-sandbox", backend = "e2b", stack = each.key }
}

data "aws_iam_policy_document" "e2b_infra" {
  for_each = local.e2b_infra_stacks

  statement {
    sid       = "StateBucketList"
    actions   = ["s3:ListBucket"]
    resources = ["arn:${local.part}:s3:::${var.state_bucket}"]
  }

  statement {
    sid       = "StateObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = [for p in each.value.state_patterns : "arn:${local.part}:s3:::${var.state_bucket}/${p}"]
  }

  statement {
    sid = "StateKms"
    actions = [
      "kms:Decrypt",
      "kms:DescribeKey",
      "kms:Encrypt",
      "kms:GenerateDataKey",
      "kms:ReEncryptFrom",
      "kms:ReEncryptTo",
    ]
    resources = [
      var.state_kms_key_arn != "" ? var.state_kms_key_arn : "arn:${local.part}:kms:${var.region}:${local.account}:key/*",
    ]
  }

  statement {
    sid       = "SsmManagedKms"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["ssm.${var.region}.amazonaws.com"]
    }
  }

  statement {
    sid = "E2bComputeNetworkAndObservability"
    actions = [
      "autoscaling:*",
      "ec2:*",
      "logs:*",
      "route53resolver:*",
      "ssm:*",
    ]
    resources = ["*"]
  }

  statement {
    sid     = "E2bEgressLogBuckets"
    actions = ["s3:*"]
    resources = [
      "arn:${local.part}:s3:::${var.e2b_name_prefix}*-egress-logs-${local.account}",
      "arn:${local.part}:s3:::${var.e2b_name_prefix}*-egress-logs-${local.account}/*",
    ]
  }

  statement {
    sid = "E2bHostIamRead"
    actions = [
      "iam:GetInstanceProfile",
      "iam:GetPolicy",
      "iam:GetPolicyVersion",
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfilesForRole",
      "iam:ListRolePolicies",
      "iam:ListRoleTags",
    ]
    resources = ["*"]
  }

  statement {
    sid = "E2bHostIamManage"
    actions = [
      "iam:AddRoleToInstanceProfile",
      "iam:AttachRolePolicy",
      "iam:CreateInstanceProfile",
      "iam:CreateRole",
      "iam:DeleteInstanceProfile",
      "iam:DeleteRole",
      "iam:DeleteRolePolicy",
      "iam:DetachRolePolicy",
      "iam:PassRole",
      "iam:PutRolePolicy",
      "iam:RemoveRoleFromInstanceProfile",
      "iam:TagInstanceProfile",
      "iam:TagRole",
      "iam:UntagInstanceProfile",
      "iam:UntagRole",
      "iam:UpdateAssumeRolePolicy",
      "iam:UpdateRole",
    ]
    resources = [
      "arn:${local.part}:iam::${local.account}:role/${var.e2b_name_prefix}*",
      "arn:${local.part}:iam::${local.account}:instance-profile/${var.e2b_name_prefix}*",
    ]
  }
}

resource "aws_iam_role_policy" "e2b_infra" {
  for_each = local.e2b_infra_stacks
  name     = "e2b-infra-opentofu"
  role     = aws_iam_role.e2b_infra[each.key].id
  policy   = data.aws_iam_policy_document.e2b_infra[each.key].json
}

output "e2b_infra_role_arns" {
  description = "Manual OpenTofu deploy roles: set as E2B_INFRA_ROLE_ARN in GitHub environments e2b-develop and e2b-production."
  value       = { for k, r in aws_iam_role.e2b_infra : k => r.arn }
}
