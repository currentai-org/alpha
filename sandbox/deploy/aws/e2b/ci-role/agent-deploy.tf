# The roles agent-service-deploy.yml's deploy-aws job assumes to run ../../agent/deploy.sh against one stack of the
# agent pair (../../agent/). They live here, beside the template-build roles, because this root owns the account's
# one GitHub OIDC provider and has its own state; ../../agent/ keeps one workspace per stack.
#
# One role per stack in var.stacks. <deploy_role_prefix>-develop reaches only the develop stack and <deploy_role_prefix>-production only
# production's; trust.tf says which workflow runs may assume each. Each grants what deploy.sh calls:
#
#   terraform init / workspace select / output   s3:ListBucket on the state bucket, s3:GetObject on the stack's state
#   aws s3 cp src/<sha>.tar.gz                   s3:PutObject on the stack's source bucket, src/ only
#   aws ssm get-parameter (the E2B team key)     ssm:GetParameter on the stack's E2B hosts' team-api-key, KMS through SSM
#   aws ssm put-parameter (SecureString)         ssm:PutParameter on the stack's two env parameters, KMS through SSM
#   aws ssm send-command potluck-release         ssm:SendCommand on AWS-RunShellScript and the stack's instances
#   aws ssm get-command-invocation               ssm:GetCommandInvocation (takes no resource scoping)
#
# The stack's instances are matched by the tags ../../agent/main.tf puts on everything it builds (project, stack), so a
# replaced host needs no change here. Output agent_role_arns become the stack's environment variable
# AGENT_AWS_DEPLOY_ROLE_ARN_DEVELOP or _PRODUCTION.

variable "state_bucket" {
  description = "The state bucket ../../agent/ was initialised with (its -backend-config=bucket). The deploy role reads that stack's state for deploy.sh's outputs."
  type        = string
}

locals {
  all_agent_stacks = {
    develop = {
      role_name         = "${var.deploy_role_prefix}-develop"
      alpha_environment = "agent-develop"
      alpha_refs        = ["refs/heads/main"]
      # The default workspace holds develop; any other workspace's state sits under env:/<workspace>/.
      state_key = "agent/terraform.tfstate"
    }
    production = {
      role_name         = "${var.deploy_role_prefix}-production"
      alpha_environment = "production"
      alpha_refs        = ["refs/heads/main", "refs/tags/v*"]
      state_key         = "env:/production/agent/terraform.tfstate"
    }
  }
  agent_stacks = var.enable_agent_deploy_roles ? { for k, v in local.all_agent_stacks : k => v if contains(var.stacks, k) } : {}
  account      = data.aws_caller_identity.current.account_id
  part         = data.aws_partition.current.partition
}

resource "aws_iam_role" "agent_deploy" {
  for_each             = local.agent_stacks
  name                 = each.value.role_name
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  description          = "agent-service-deploy.yml releases the ${each.key} agent pair with deploy.sh"
  assume_role_policy   = data.aws_iam_policy_document.github_trust["agent-${each.key}"].json
  max_session_duration = 3600 # two potluck-release builds, each capped at 30 minutes by deploy.sh
  tags                 = { project = "agent-service", stack = each.key }
}

data "aws_iam_policy_document" "agent_deploy" {
  for_each = local.agent_stacks
  statement {
    sid       = "ListState"
    actions   = ["s3:ListBucket"]
    resources = ["arn:${local.part}:s3:::${var.state_bucket}"]
  }
  statement {
    sid       = "ReadStackState"
    actions   = ["s3:GetObject"]
    resources = ["arn:${local.part}:s3:::${var.state_bucket}/${each.value.state_key}"]
  }
  statement {
    sid       = "UploadSource"
    actions   = ["s3:PutObject"]
    resources = ["arn:${local.part}:s3:::potluck-agent-${each.key}-source-${local.account}/src/*"]
  }
  statement {
    sid       = "WriteEnv"
    actions   = ["ssm:PutParameter"]
    resources = [for role in ["agent"] : "arn:${local.part}:ssm:${var.region}:${local.account}:parameter/potluck-agent-${each.key}/${role}/env"]
  }
  statement {
    # The E2B team key ../../e2b/ writes for the stack's own hosts only, matched by the same Name patterns the
    # template roles use, so the develop role cannot read production's key.
    sid       = "ReadE2bTeamKey"
    actions   = ["ssm:GetParameter"]
    resources = [for n in local.all_roles[each.key].host_names : "arn:${local.part}:ssm:${var.region}:${local.account}:parameter/${n}/team-api-key"]
  }
  statement {
    # The state bucket's default encryption (alias/tofu-state, step0-state.sh) and the SecureString parameters' keys;
    # only those two services may use them on the role's behalf, so OpenTofu's own encryption of E2B state, which
    # calls KMS directly, stays out of reach.
    sid       = "KmsThroughS3AndSsm"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["s3.${var.region}.amazonaws.com", "ssm.${var.region}.amazonaws.com"]
    }
  }
  statement {
    sid       = "RunShellDocument"
    actions   = ["ssm:SendCommand"]
    resources = ["arn:${local.part}:ssm:${var.region}::document/AWS-RunShellScript"]
  }
  statement {
    sid       = "ReleaseOnStackHosts"
    actions   = ["ssm:SendCommand"]
    resources = ["arn:${local.part}:ec2:${var.region}:${local.account}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "ssm:resourceTag/project"
      values   = ["agent-service"]
    }
    condition {
      test     = "StringEquals"
      variable = "ssm:resourceTag/stack"
      values   = [each.key]
    }
  }
  statement {
    sid       = "ReadCommandResult"
    actions   = ["ssm:GetCommandInvocation"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "agent_deploy" {
  for_each = local.agent_stacks
  name     = "release-agent-pair"
  role     = aws_iam_role.agent_deploy[each.key].id
  policy   = data.aws_iam_policy_document.agent_deploy[each.key].json
}

output "agent_role_arns" {
  description = "Each stack's deploy role: set as AGENT_AWS_DEPLOY_ROLE_ARN_DEVELOP or _PRODUCTION in that stack's GitHub environment."
  value       = { for k, r in aws_iam_role.agent_deploy : k => r.arn }
}
