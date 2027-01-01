# Optional OIDC roles for .github/workflows/e2b-infra-deploy.yml (manual OpenTofu plan/apply/destroy of ../).
# Disabled by default so existing ci-role deployments and negative-trust rehearsals do not change unless opted in.
#
# Intended for a dedicated E2B AWS account (isolated from EKS, RDS, Secrets Manager, backups and custodial KMS) and
# gated by protected GitHub Environments (e2b-develop, e2b-production) with required human reviewers.
#
# IMPORTANT: deploy/aws/standup/step0-state.sh denies s3:GetObject on e2b/* to every principal not listed in
# ADMIN_ROLE_PATTERNS. After creating these roles, re-run step0-state.sh with these role ARNs included in
# ADMIN_ROLE_PATTERNS so the workflow can read and lock OpenTofu state.

variable "enable_infra_deploy_roles" {
  description = "Create OIDC IAM roles for manual OpenTofu execution of sandbox/deploy/aws/e2b/ via GitHub Actions."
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
      bucket_patterns = [
        "${var.e2b_name_prefix}-2*",
        "${var.e2b_name_prefix}-egress-logs-${local.account}",
        "${var.e2b_name_prefix}-develop*-*",
      ]
    }
    production = {
      role_name         = "${var.infra_deploy_role_prefix}-production"
      alpha_environment = "e2b-production"
      alpha_refs        = ["refs/heads/main", "refs/tags/v*"]
      state_patterns    = ["env:/production*/e2b/*"]
      bucket_patterns = [
        "${var.e2b_name_prefix}-production*-*",
      ]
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
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["${var.alpha.subject_prefix}:environment:${coalesce(var.alpha.environment, each.value.alpha_environment)}"]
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

  # Covers both module.e2b's shipped-files bucket (bucket_prefix = "${local.name}-") and
  # egress-logs.tf's flow/DNS log bucket ("${local.name}-egress-logs-${account}"), isolated per stack.
  statement {
    sid = "E2bStackBuckets"
    actions = [
      "s3:CreateBucket",
      "s3:DeleteBucket",
      "s3:DeleteBucketPolicy",
      "s3:DeleteObject",
      "s3:DeleteObjectVersion",
      "s3:GetAccelerateConfiguration",
      "s3:GetBucket*",
      "s3:GetEncryptionConfiguration",
      "s3:GetLifecycleConfiguration",
      "s3:GetObject",
      "s3:GetObjectTagging",
      "s3:GetObjectVersion",
      "s3:GetReplicationConfiguration",
      "s3:ListBucket",
      "s3:ListBucketVersions",
      "s3:PutBucketLogging",
      "s3:PutBucketPolicy",
      "s3:PutBucketPublicAccessBlock",
      "s3:PutBucketTagging",
      "s3:PutBucketVersioning",
      "s3:PutEncryptionConfiguration",
      "s3:PutLifecycleConfiguration",
      "s3:PutObject",
    ]
    resources = concat(
      [for p in each.value.bucket_patterns : "arn:${local.part}:s3:::${p}"],
      [for p in each.value.bucket_patterns : "arn:${local.part}:s3:::${p}/*"],
    )
  }

  statement {
    sid = "Ec2AndAsgDescribe"
    actions = [
      "autoscaling:Describe*",
      "ec2:Describe*",
      "ec2:Get*",
    ]
    resources = ["*"]
  }

  statement {
    sid = "Ec2CreateTagged"
    actions = [
      "ec2:AllocateAddress",
      "ec2:CreateFlowLogs",
      "ec2:CreateInternetGateway",
      "ec2:CreateLaunchTemplate",
      "ec2:CreateRouteTable",
      "ec2:CreateSecurityGroup",
      "ec2:CreateSubnet",
      "ec2:CreateTags",
      "ec2:CreateVpc",
    ]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/project"
      values   = ["agent-sandbox"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/backend"
      values   = ["e2b"]
    }
  }

  statement {
    sid = "Ec2MutateTagged"
    actions = [
      "ec2:AssociateRouteTable",
      "ec2:AttachInternetGateway",
      "ec2:AuthorizeSecurityGroupEgress",
      "ec2:AuthorizeSecurityGroupIngress",
      "ec2:CreateLaunchTemplateVersion",
      "ec2:CreateRoute",
      "ec2:DeleteFlowLogs",
      "ec2:DeleteInternetGateway",
      "ec2:DeleteLaunchTemplate",
      "ec2:DeleteRoute",
      "ec2:DeleteRouteTable",
      "ec2:DeleteSecurityGroup",
      "ec2:DeleteSubnet",
      "ec2:DeleteTags",
      "ec2:DeleteVpc",
      "ec2:DeleteVpcPeeringConnection",
      "ec2:DetachInternetGateway",
      "ec2:DisassociateRouteTable",
      "ec2:ModifyLaunchTemplate",
      "ec2:ModifySubnetAttribute",
      "ec2:ModifyVpcAttribute",
      "ec2:ModifyVpcPeeringConnectionOptions",
      "ec2:ReleaseAddress",
      "ec2:RevokeSecurityGroupEgress",
      "ec2:RevokeSecurityGroupIngress",
    ]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:ResourceTag/project"
      values   = ["agent-sandbox"]
    }
    condition {
      test     = "StringEquals"
      variable = "ec2:ResourceTag/backend"
      values   = ["e2b"]
    }
  }

  # An incoming cross-account VPC peering connection carries no tags in this account until accepted and tagged.
  statement {
    sid       = "Ec2AcceptPeering"
    actions   = ["ec2:AcceptVpcPeeringConnection"]
    resources = ["arn:${local.part}:ec2:${var.region}:${local.account}:vpc-peering-connection/*"]
  }

  statement {
    sid = "AutoscalingManage"
    actions = [
      "autoscaling:CreateAutoScalingGroup",
      "autoscaling:CreateOrUpdateTags",
      "autoscaling:DeleteAutoScalingGroup",
      "autoscaling:DeleteTags",
      "autoscaling:UpdateAutoScalingGroup",
    ]
    resources = [
      for n in local.all_roles[each.key].host_names :
      "arn:${local.part}:autoscaling:${var.region}:${local.account}:autoScalingGroup:*:autoScalingGroupName/${n}"
    ]
  }

  statement {
    sid = "SsmRead"
    actions = [
      "ssm:DescribeAssociation",
      "ssm:DescribeAssociationExecutions",
      "ssm:DescribeDocument",
      "ssm:DescribeParameters",
      "ssm:GetDocument",
      "ssm:ListAssociations",
      "ssm:ListTagsForResource",
    ]
    resources = ["*"]
  }

  statement {
    sid       = "SsmUbuntuAmiParam"
    actions   = ["ssm:GetParameter"]
    resources = ["arn:${local.part}:ssm:${var.region}::parameter/aws/service/canonical/ubuntu/*"]
  }

  statement {
    sid = "SsmTeamKeyManage"
    actions = [
      "ssm:AddTagsToResource",
      "ssm:DeleteParameter",
      "ssm:GetParameter",
      "ssm:PutParameter",
      "ssm:RemoveTagsFromResource",
    ]
    resources = [
      for n in local.all_roles[each.key].host_names :
      "arn:${local.part}:ssm:${var.region}:${local.account}:parameter/${n}/team-api-key"
    ]
  }

  statement {
    sid       = "SsmTeamKeyCutoverRead"
    actions   = ["ssm:GetParameter"]
    resources = ["arn:${local.part}:ssm:${var.region}:${local.account}:parameter/${var.e2b_name_prefix}*/team-api-key"]
  }

  statement {
    sid = "SsmHostDocuments"
    actions = [
      "ssm:AddTagsToResource",
      "ssm:CreateDocument",
      "ssm:DeleteDocument",
      "ssm:RemoveTagsFromResource",
      "ssm:UpdateDocument",
      "ssm:UpdateDocumentDefaultVersion",
    ]
    resources = [
      for n in local.all_roles[each.key].host_names :
      "arn:${local.part}:ssm:${var.region}:${local.account}:document/${n}-*"
    ]
  }

  statement {
    sid = "SsmHostAssociations"
    actions = [
      "ssm:CreateAssociation",
      "ssm:DeleteAssociation",
      "ssm:UpdateAssociation",
    ]
    resources = concat(
      [for n in local.all_roles[each.key].host_names : "arn:${local.part}:ssm:${var.region}:${local.account}:document/${n}-*"],
      ["arn:${local.part}:ssm:${var.region}:${local.account}:association/*"],
    )
  }

  statement {
    sid = "Route53ResolverAndS3LogDelivery"
    actions = [
      "logs:CreateLogDelivery",
      "logs:DeleteLogDelivery",
      "logs:DescribeLogGroups",
      "logs:DescribeResourcePolicies",
      "logs:GetLogDelivery",
      "logs:ListLogDeliveries",
      "logs:PutResourcePolicy",
      "logs:UpdateLogDelivery",
      "route53resolver:AssociateFirewallRuleGroup",
      "route53resolver:AssociateResolverQueryLogConfig",
      "route53resolver:CreateFirewallDomainList",
      "route53resolver:CreateFirewallRule",
      "route53resolver:CreateFirewallRuleGroup",
      "route53resolver:CreateResolverQueryLogConfig",
      "route53resolver:DeleteFirewallDomainList",
      "route53resolver:DeleteFirewallRule",
      "route53resolver:DeleteFirewallRuleGroup",
      "route53resolver:DeleteResolverQueryLogConfig",
      "route53resolver:DisassociateFirewallRuleGroup",
      "route53resolver:DisassociateResolverQueryLogConfig",
      "route53resolver:Get*",
      "route53resolver:List*",
      "route53resolver:TagResource",
      "route53resolver:UntagResource",
      "route53resolver:UpdateFirewallDomains",
      "route53resolver:UpdateFirewallRule",
    ]
    resources = ["*"]
  }

  statement {
    sid = "E2bHostIamRead"
    actions = [
      "iam:GetInstanceProfile",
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
    sid = "E2bHostIamCreate"
    actions = [
      "iam:CreateInstanceProfile",
      "iam:CreateRole",
    ]
    resources = concat(
      [for n in local.all_roles[each.key].host_names : "arn:${local.part}:iam::${local.account}:role/${n}"],
      [for n in local.all_roles[each.key].host_names : "arn:${local.part}:iam::${local.account}:instance-profile/${n}"],
    )
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/project"
      values   = ["agent-sandbox"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/backend"
      values   = ["e2b"]
    }
  }

  # module.e2b uses only an inline policy on the EC2 instance role; managed policy attachment and
  # trust-policy updates are intentionally excluded.
  statement {
    sid = "E2bHostIamManage"
    actions = [
      "iam:AddRoleToInstanceProfile",
      "iam:DeleteInstanceProfile",
      "iam:DeleteRole",
      "iam:DeleteRolePolicy",
      "iam:PutRolePolicy",
      "iam:RemoveRoleFromInstanceProfile",
      "iam:TagInstanceProfile",
      "iam:TagRole",
      "iam:UntagInstanceProfile",
      "iam:UntagRole",
      "iam:UpdateRole",
    ]
    resources = concat(
      [for n in local.all_roles[each.key].host_names : "arn:${local.part}:iam::${local.account}:role/${n}"],
      [for n in local.all_roles[each.key].host_names : "arn:${local.part}:iam::${local.account}:instance-profile/${n}"],
    )
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/project"
      values   = ["agent-sandbox"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/backend"
      values   = ["e2b"]
    }
  }

  statement {
    sid     = "E2bHostIamPassRole"
    actions = ["iam:PassRole"]
    resources = [
      for n in local.all_roles[each.key].host_names :
      "arn:${local.part}:iam::${local.account}:role/${n}"
    ]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ec2.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/project"
      values   = ["agent-sandbox"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/backend"
      values   = ["e2b"]
    }
  }

  statement {
    sid     = "DenyManageCiAndInfraRoles"
    effect  = "Deny"
    actions = ["iam:*"]
    resources = [
      "arn:${local.part}:iam::${local.account}:role/${var.infra_deploy_role_prefix}-*",
      "arn:${local.part}:iam::${local.account}:role/${var.e2b_name_prefix}-ci-*",
      "arn:${local.part}:iam::${local.account}:role/${var.deploy_role_prefix}-*",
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
  description = "Manual OpenTofu deploy roles: set as E2B_INFRA_ROLE_ARN in protected GitHub Environments e2b-develop and e2b-production."
  value       = { for k, r in aws_iam_role.e2b_infra : k => r.arn }
}
