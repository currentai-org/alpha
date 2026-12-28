# Who may use the role, and on what. Run by .github/workflows/aws-standup-portability.yml against a mock AWS:
# no credentials, and nothing is created.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com" }
  }
}

variables {
  github_subject_prefix = "repo:owner@1/bot@2"
  github_repository     = "owner/bot"
}

run "only_the_release_workflow_on_main_may_use_it" {
  command = plan
  assert {
    condition = jsondecode(aws_iam_role.release.assume_role_policy).Statement[0].Condition == {
      StringEquals = {
        "token.actions.githubusercontent.com:aud"              = "sts.amazonaws.com"
        "token.actions.githubusercontent.com:sub"              = "repo:owner@1/bot@2:ref:refs/heads/main"
        "token.actions.githubusercontent.com:job_workflow_ref" = "owner/bot/.github/workflows/release-prd.yml@refs/heads/main"
      }
    }
    error_message = "The role must trust release-prd.yml as it is on main, and nothing else."
  }
}

run "it_sends_one_document_to_the_production_host" {
  command = plan
  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.release.policy).Statement : s.Resource if s.Action == "ssm:SendCommand"
      ] == [
      "arn:aws:ec2:eu-central-1:111111111111:instance/*",
      "arn:aws:ssm:eu-central-1:111111111111:document/currentbot-prd-release",
    ]
    error_message = "The role may send its own document and no other, never a shell."
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.release.policy).Statement[0].Condition.StringEquals["aws:ResourceTag/Name"] == "currentbot-prd"
    error_message = "The host it may send to must be tagged Name=currentbot-prd."
  }
  assert {
    condition     = length(jsondecode(aws_iam_role_policy.release.policy).Statement) == 3
    error_message = "The role holds three statements. A new one needs a reason and a check here."
  }
}

run "the_document_takes_a_digest_and_nothing_else" {
  command = plan
  assert {
    condition = {
      for name, p in jsondecode(aws_ssm_document.release.content).parameters : name => p.allowedPattern
    } == { digest = "^sha256:[0-9a-f]{64}$" }
    error_message = "The document's only parameter must be a digest."
  }
}
