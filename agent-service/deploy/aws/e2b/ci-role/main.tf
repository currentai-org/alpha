# The roles agent-service-deploy.yml's template and contract jobs assume to run ../../../e2b-template/build-on-host.sh
# and the sandbox contract suite on an E2B host over SSM. Same account as the hosts.
#
# One role per stack, because a develop run must not reach production hosts: every host carries the same project and
# backend tags, so the host's Name tag is what scopes SendCommand. The develop role reaches only the develop host and
# the production role only production's. With one account per environment (docs/aws-org-standup.md), each account
# applies this root with `-var 'stacks=["develop"]'` or `-var 'stacks=["production"]'` and holds only its own roles.
#
# Its own root and state, not a resource in ../: that root holds one workspace per host, and a cutover destroys the
# old host's workspace (../README.md, Cutting over to a new machine), which would take this account-wide role with it.
# Hosts are matched by the tags ../main.tf puts on every stack, not by instance id, so a cutover or a replaced
# instance needs no change here.
#
#   AWS_PROFILE=<account profile> tofu init -backend-config=bucket=<state bucket> -backend-config=region=<region>
#   AWS_PROFILE=<account profile> tofu plan -out=<plan> -var state_bucket=<state bucket> -var 'stacks=["develop"]' \
#       -var 'alpha={subject_prefix="repo:<owner>@<owner id>/<repo>@<repo id>"}'
#   # add -var create_github_oidc_provider=false when the account already has the GitHub provider. A plan cannot see
#   # the clash: without the flag the apply fails with EntityAlreadyExists.
#
# agent-deploy.tf adds the roles the same workflow's deploy-aws job assumes to release the agent pair (../../agent/).

terraform {
  required_version = ">= 1.10" # Terraform 1.10+ supports native S3 lockfiles (use_lockfile = true)
  backend "s3" {
    key          = "e2b-ci-role/terraform.tfstate" # same bucket as ../, passed at init with the region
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
    tags = merge(var.extra_tags, { project = "agent-sandbox", backend = "e2b" })
  }
}

variable "e2b_name_prefix" {
  description = "The E2B root's name_prefix: names the CI roles (<prefix>-ci-<stack>) and the hosts they reach. An existing installation passes the prefix its live stacks were built with, or the plan replaces its roles."
  type        = string
  default     = "alpha-e2b"
}

variable "deploy_role_prefix" {
  description = "Names the agent deploy roles (<prefix>-<stack>). An existing installation passes its live roles' prefix."
  type        = string
  default     = "alpha-agent-deploy"
}

variable "region" {
  description = "The region of the E2B hosts and the agent pair."
  type        = string
  default     = "eu-central-1"
}

variable "stacks" {
  description = "Which stacks' roles this account holds. One account per environment holds one; a single shared account holds both."
  type        = set(string)
  default     = ["develop", "production"]
  validation {
    condition     = length(var.stacks) > 0 && alltrue([for s in var.stacks : contains(["develop", "production"], s)])
    error_message = "stacks lists develop, production or both."
  }
}

variable "extra_tags" {
  description = "Tags an organization's tag policy requires (owner, cost centre), added to every resource. The project and backend tags are fixed: IAM conditions match them."
  type        = map(string)
  default     = {}
}

variable "permissions_boundary_arn" {
  description = "A permissions boundary the organization requires on every role, or null."
  type        = string
  default     = null
}

variable "iam_path" {
  description = "The path the roles are created under."
  type        = string
  default     = "/"
}

variable "create_github_oidc_provider" {
  description = "false when the account already has an IAM OIDC provider for token.actions.githubusercontent.com (an apply that fails with EntityAlreadyExists means it does); it is then looked up."
  type        = bool
  default     = true
}

variable "use_github_environments" {
  description = "When true (default), OIDC trust requires a GitHub Environment sub claim; when false, trusts repo-level runs on allowed refs (main / v* tags) without GitHub Environments."
  type        = bool
  default     = true
}

variable "enable_agent_deploy_roles" {
  description = "When true (default), creates the EC2 agent-pair deploy roles in agent-deploy.tf. Set false in accounts that run agent-service on Kubernetes instead of EC2."
  type        = bool
  default     = true
}

variable "alpha" {
  description = "The repository whose deploy workflow may assume the roles, trusted by GitHub environment rather than branch (trust.tf)."
  type = object({
    # GitHub's immutable subject for the repository: repo:<owner>@<owner id>/<repo>@<repo id>, from
    # repos/<owner>/<repo>/actions/oidc/customization/sub. A fork passes its own.
    subject_prefix = string
    # The deploy workflow as job_workflow_ref names it, without the @ref.
    workflow = optional(string, "currentai-org/alpha/.github/workflows/agent-service-deploy.yml")
    # A rehearsal in an empty account sets both, so one throwaway environment and ref stand in for every stack's.
    # Unset, each role keeps its own environment and refs (locals below).
    environment = optional(string)
    refs        = optional(list(string))
  })
}

locals {
  github_oidc_url = "https://token.actions.githubusercontent.com"
  oidc_arn = (var.create_github_oidc_provider
    ? aws_iam_openid_connect_provider.github[0].arn
  : data.aws_iam_openid_connect_provider.github[0].arn)
}

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.create_github_oidc_provider ? 1 : 0
  url            = local.github_oidc_url
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_openid_connect_provider" "github" {
  count = var.create_github_oidc_provider ? 0 : 1
  url   = local.github_oidc_url
}

locals {
  # alpha_environment and alpha_refs = the GitHub environment and workflow refs that may assume the role (trust.tf);
  # host_names = StringLike patterns on the host's Name tag (the stack name ../main.tf sets). The bare prefix is the
  # develop host exactly; the production pattern does not match it.
  all_roles = {
    develop = {
      role_name         = "${var.e2b_name_prefix}-ci-develop"
      alpha_environment = "agent-develop"
      alpha_refs        = ["refs/heads/main"]
      host_names        = [var.e2b_name_prefix, "${var.e2b_name_prefix}-develop*"]
    }
    production = {
      role_name         = "${var.e2b_name_prefix}-ci-production"
      alpha_environment = "production"
      alpha_refs        = ["refs/heads/main", "refs/tags/v*"]
      host_names        = ["${var.e2b_name_prefix}-production*"]
    }
  }
  roles = { for k, v in local.all_roles : k => v if contains(var.stacks, k) }
}

data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

resource "aws_iam_role" "ci" {
  for_each             = local.roles
  name                 = each.value.role_name
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  description          = "agent-service-deploy.yml builds the hermes E2B template on the ${each.key} host over SSM"
  assume_role_policy   = data.aws_iam_policy_document.github_trust["e2b-${each.key}"].json
  max_session_duration = 7200 # the job asks for 90 minutes: an hour-long SSM command outlives the default hour
}

data "aws_iam_policy_document" "ci" {
  for_each = local.roles
  # The document carries no tags, so it gets a statement without the tag condition.
  statement {
    actions   = ["ssm:SendCommand"]
    resources = ["arn:${data.aws_partition.current.partition}:ssm:${var.region}::document/AWS-RunShellScript"]
  }
  statement {
    actions   = ["ssm:SendCommand"]
    resources = ["arn:${data.aws_partition.current.partition}:ec2:${var.region}:${data.aws_caller_identity.current.account_id}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "ssm:resourceTag/project"
      values   = ["agent-sandbox"]
    }
    condition {
      test     = "StringEquals"
      variable = "ssm:resourceTag/backend"
      values   = ["e2b"]
    }
    condition {
      test     = "StringLike"
      variable = "ssm:resourceTag/Name"
      values   = each.value.host_names
    }
  }
  statement {
    # Neither takes resource-level scoping. The host is an Auto Scaling group of one, so the job looks up its
    # InService instance at run time, the way the module's session_command does.
    actions   = ["ssm:GetCommandInvocation", "autoscaling:DescribeAutoScalingGroups"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "ci" {
  for_each = local.roles
  name     = "send-build-command"
  role     = aws_iam_role.ci[each.key].id
  policy   = data.aws_iam_policy_document.ci[each.key].json
}

output "role_arns" {
  description = "Each stack's template role: set as E2B_CI_ROLE_ARN_DEVELOP or _PRODUCTION in that stack's GitHub environment."
  value       = { for k, r in aws_iam_role.ci : k => r.arn }
}
