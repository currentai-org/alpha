# Where every environment's alarms go: one SNS topic per account, delivered to a Slack channel by Amazon Q Developer in
# chat applications (formerly AWS Chatbot), and to an email address if one is given. Each bot's own alarms are in
# modules/bot/alarms.tf; the GuardDuty rule is here because a detector belongs to the account, not to a bot.

# Not KMS-encrypted: alarm and finding notices carry resource ids and states, never a secret or a message, and an
# encrypted topic needs CloudWatch, EventBridge and Chatbot each named in a key policy.
resource "aws_sns_topic" "alerts" {
  name = "currentbot-alerts"
}

resource "aws_sns_topic_policy" "alerts" {
  arn = aws_sns_topic.alerts.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AlarmsAndFindingsFromThisAccount"
      Effect    = "Allow"
      Principal = { Service = ["cloudwatch.amazonaws.com", "events.amazonaws.com"] }
      Action    = "sns:Publish"
      Resource  = aws_sns_topic.alerts.arn
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.this.account_id }
        # Only this stack's alarms and its GuardDuty rule: another alarm or rule in the account cannot post here.
        ArnLike = { "aws:SourceArn" = [
          "arn:${data.aws_partition.this.partition}:cloudwatch:${var.region}:${data.aws_caller_identity.this.account_id}:alarm:currentbot-*",
          aws_cloudwatch_event_rule.guardduty.arn,
        ] }
      }
    }]
  })
}

data "aws_caller_identity" "this" {}

resource "aws_sns_topic_subscription" "email" {
  count     = var.alert_email == null ? 0 : 1
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# GuardDuty findings of medium severity and above (4.0 and up), in this account's own event bus. Where a delegated
# administrator runs GuardDuty, its account receives these findings as well; the rehearsal's sample finding
# (README, Alerts) is what shows this rule fires in a member account.
resource "aws_cloudwatch_event_rule" "guardduty" {
  name        = "currentbot-guardduty-findings"
  description = "GuardDuty findings of severity 4 or more, to the alerts topic"
  event_pattern = jsonencode({
    source        = ["aws.guardduty"]
    "detail-type" = ["GuardDuty Finding"]
    detail        = { severity = [{ numeric = [">=", 4] }] }
  })
}

resource "aws_cloudwatch_event_target" "guardduty" {
  rule = aws_cloudwatch_event_rule.guardduty.name
  arn  = aws_sns_topic.alerts.arn
}

# Slack delivery. The workspace is authorized once per account, by a person, in the console (README, Alerts); until
# then slack_team_id is null and this is skipped, and the topic still holds every alarm. The role carries no
# permissions, and the guardrail caps what any channel member's command may do at reading this stack's own alarms: an
# AWS managed read-only policy would let them pull any log group or metric in the account into Slack. The provider's
# default guardrail would be AdministratorAccess.
resource "aws_iam_role" "chatbot" {
  count                = var.slack_team_id == null ? 0 : 1
  name                 = "currentbot-alerts-chatbot"
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "chatbot.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.this.account_id } }
    }]
  })
}

resource "aws_iam_policy" "chatbot_guardrail" {
  count       = var.slack_team_id == null ? 0 : 1
  name        = "currentbot-alerts-chatbot-guardrail"
  path        = var.iam_path
  description = "The most a command from the alerts channel may do: read this stack's alarms."
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "cloudwatch:DescribeAlarms"
      Resource = "arn:${data.aws_partition.this.partition}:cloudwatch:${var.region}:${data.aws_caller_identity.this.account_id}:alarm:currentbot-*"
    }]
  })
}

resource "aws_chatbot_slack_channel_configuration" "alerts" {
  count = var.slack_team_id == null ? 0 : 1
  # The service's control plane runs in four regions only; the topic may be in any.
  region                      = "eu-west-1"
  configuration_name          = "currentbot-alerts"
  iam_role_arn                = aws_iam_role.chatbot[0].arn
  slack_team_id               = var.slack_team_id
  slack_channel_id            = var.slack_channel_id
  sns_topic_arns              = [aws_sns_topic.alerts.arn]
  guardrail_policy_arns       = [aws_iam_policy.chatbot_guardrail[0].arn]
  user_authorization_required = true
  logging_level               = "ERROR"
  lifecycle {
    precondition {
      condition     = var.slack_channel_id != null
      error_message = "slack_team_id is set; set slack_channel_id too."
    }
  }
}

data "aws_partition" "this" {}
