# The role worker-develop.yml's roll job assumes to release the develop worker (the repository's deploy/aws/, applied with
# -var role=worker) with that root's stack.sh, so the worker runs main's image without a hand step. Develop only: a
# production worker is released by hand. It lives here, beside the agent deploy roles, because this root owns the
# account's one GitHub OIDC provider and its trust (trust.tf).
#
# One role, made when var.stacks holds develop. It reaches only the worker stack's state, env secret and host, and
# trust.tf admits only var.alpha.worker_workflow, from a job naming the worker-develop environment, on main. It grants
# what `STACK=<worker_stack> stack.sh env`, `release`, `smoke` and `revision` call:
#
#   tofu init / workspace select / output        s3:ListBucket on the state bucket, s3:GetObject on the worker's state
#   aws secretsmanager put-secret-value (env)    secretsmanager:PutSecretValue on the worker's env secret only
#   aws ssm send-command (release, smoke, ...)   ssm:SendCommand on AWS-RunShellScript and the worker stack's instances
#   aws ssm get-command-invocation               ssm:GetCommandInvocation (takes no resource scoping)
#   the state bucket's and the secret's keys     KMS through S3 and Secrets Manager only
#
# The image digest needs no AWS call: stack.sh resolves it from ghcr.io anonymously, and the workflow passes a digest.
# The host reads the secret with its own instance role. The worker's instance is matched by the tags
# deploy/aws/main.tf puts on everything it builds (project=alpha-web, stack=<worker_stack>), so a replaced
# host needs no change here. Output worker_role_arns.develop becomes the worker-develop environment's variable
# WORKER_AWS_DEPLOY_ROLE_ARN.

variable "worker_stack" {
  description = "The develop worker's stack in the repository's deploy/aws/ (STACK=, its workspace): names its state key (env:/<stack>/web/terraform.tfstate), its env secret (alpha-web-<stack>/env) and the stack tag on its host."
  type        = string
  default     = "worker"
  validation {
    # The default workspace holds the stack named web, a web; a worker is always a named workspace.
    condition     = var.worker_stack != "web" && can(regex("^[a-z0-9-]+$", var.worker_stack))
    error_message = "worker_stack is a workspace name other than web."
  }
}

variable "worker_role_name" {
  description = "Names the develop worker's deploy role. An existing installation passes its live role's name."
  type        = string
  default     = "alpha-worker-deploy-develop"
}

locals {
  all_worker_stacks = {
    develop = {
      role_name         = var.worker_role_name
      alpha_environment = "worker-develop"
      alpha_refs        = ["refs/heads/main"]
      state_key         = "env:/${var.worker_stack}/web/terraform.tfstate"
      # Secrets Manager appends six random characters to a secret's ARN.
      env_secret = "arn:${local.part}:secretsmanager:${var.region}:${local.account}:secret:alpha-web-${var.worker_stack}/env-??????"
    }
  }
  worker_stacks = { for k, v in local.all_worker_stacks : k => v if contains(var.stacks, k) }
}

resource "aws_iam_role" "worker_deploy" {
  for_each             = local.worker_stacks
  name                 = each.value.role_name
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  description          = "worker-develop.yml releases the ${each.key} worker with deploy/aws/stack.sh"
  assume_role_policy   = data.aws_iam_policy_document.github_trust["worker-${each.key}"].json
  max_session_duration = 3600 # stack.sh release waits at most five minutes for a heartbeat
  tags                 = { project = "alpha-web", stack = var.worker_stack }
}

data "aws_iam_policy_document" "worker_deploy" {
  for_each = local.worker_stacks
  statement {
    sid       = "ListState"
    actions   = ["s3:ListBucket"]
    resources = ["arn:${local.part}:s3:::${var.state_bucket}"]
  }
  statement {
    sid       = "ReadWorkerState"
    actions   = ["s3:GetObject"]
    resources = ["arn:${local.part}:s3:::${var.state_bucket}/${each.value.state_key}"]
  }
  statement {
    sid       = "WriteWorkerEnv"
    actions   = ["secretsmanager:PutSecretValue"]
    resources = [each.value.env_secret]
  }
  statement {
    # The state bucket's default encryption (alias/tofu-state, step0-state.sh) and the env secret's key; only those
    # two services may use them on the role's behalf.
    sid       = "KmsThroughS3AndSecretsManager"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["s3.${var.region}.amazonaws.com", "secretsmanager.${var.region}.amazonaws.com"]
    }
  }
  statement {
    sid       = "RunShellDocument"
    actions   = ["ssm:SendCommand"]
    resources = ["arn:${local.part}:ssm:${var.region}::document/AWS-RunShellScript"]
  }
  statement {
    sid       = "ReleaseOnWorkerHost"
    actions   = ["ssm:SendCommand"]
    resources = ["arn:${local.part}:ec2:${var.region}:${local.account}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "ssm:resourceTag/project"
      values   = ["alpha-web"]
    }
    condition {
      test     = "StringEquals"
      variable = "ssm:resourceTag/stack"
      values   = [var.worker_stack]
    }
  }
  statement {
    sid       = "ReadCommandResult"
    actions   = ["ssm:GetCommandInvocation"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "worker_deploy" {
  for_each = local.worker_stacks
  name     = "release-worker"
  role     = aws_iam_role.worker_deploy[each.key].id
  policy   = data.aws_iam_policy_document.worker_deploy[each.key].json
}

output "worker_role_arns" {
  description = "The develop worker's deploy role: set as WORKER_AWS_DEPLOY_ROLE_ARN in the worker-develop GitHub environment."
  value       = { for k, r in aws_iam_role.worker_deploy : k => r.arn }
}
