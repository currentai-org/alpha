# Who may assume each CI role: the deploy workflow at var.alpha.workflow (the worker's role: var.alpha.worker_workflow),
# only from a job that names the role's GitHub environment, so the environment's own protection rules are the gate. The production environment admits only v*
# tags, and creating a v* tag is restricted by a ruleset: a tag cut from reviewed main is the gate. A pull_request or
# pull_request_target run names no environment and never matches.
#
# The sub is GitHub's immutable form (owner and repository ids), so a repository re-created under the same name
# cannot match. IAM Access Analyzer does not parse it and flags the statement with
# SPECIFIC_GITHUB_REPO_AND_BRANCH_RECOMMENDED, a warning to expect.

locals {
  github_trusts = merge(
    { for k, v in local.roles : "e2b-${k}" => { alpha_environment = v.alpha_environment, alpha_refs = v.alpha_refs, workflow = var.alpha.workflow } },
    { for k, v in local.agent_stacks : "agent-${k}" => { alpha_environment = v.alpha_environment, alpha_refs = v.alpha_refs, workflow = var.alpha.workflow } },
    { for k, v in local.worker_stacks : "worker-${k}" => { alpha_environment = v.alpha_environment, alpha_refs = v.alpha_refs, workflow = var.alpha.worker_workflow } },
  )
}

data "aws_iam_policy_document" "github_trust" {
  for_each = local.github_trusts

  statement {
    sid     = "Alpha"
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
      values   = [for r in coalesce(var.alpha.refs, each.value.alpha_refs) : "${each.value.workflow}@${r}"]
    }
  }
}
