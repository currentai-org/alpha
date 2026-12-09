# Where every environment's alarms go: one SNS topic per account, and to an email address if one is given; the listed
# environments' alarm changes also go to a Slack webhook through EventBridge. Each bot's own alarms are in
# modules/bot/alarms.tf; the GuardDuty rule is here because a detector belongs to the account, not to a bot.

# Not KMS-encrypted: alarm and finding notices carry resource ids and states, never a secret or a message, and an
# encrypted topic needs CloudWatch and EventBridge each named in a key policy.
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

# Slack delivery: each listed environment's alarm changes go from EventBridge's default bus to an API destination that
# posts {"text": "..."} to a Slack Workflow Builder webhook. slack-destination.sh makes the destination outside
# OpenTofu, so the webhook's URL never enters state; this root takes only its ARN. EventBridge escapes the inserted
# values as JSON, so a reason with quotes or newlines still arrives as one valid body. The topic still holds every
# alarm, and GuardDuty findings stay on the topic only.
locals {
  slack_envs = var.slack_destination_arn == null ? toset([]) : toset([for e in var.slack_alert_envs : e if contains(keys(var.bots), e)])
}

resource "aws_iam_role" "slack" {
  count                = length(local.slack_envs) > 0 ? 1 : 0
  name                 = "currentbot-alerts-slack"
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.this.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "slack" {
  count = length(local.slack_envs) > 0 ? 1 : 0
  name  = "currentbot-alerts-slack"
  role  = aws_iam_role.slack[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "events:InvokeApiDestination"
      Resource = "${var.slack_destination_arn}*"
    }]
  })
}

resource "aws_cloudwatch_event_rule" "slack" {
  for_each    = local.slack_envs
  name        = "currentbot-${each.key}-alarms-to-slack"
  description = "Currentbot ${each.key}'s alarm state changes, to the Slack webhook"
  event_pattern = jsonencode({
    source        = ["aws.cloudwatch"]
    "detail-type" = ["CloudWatch Alarm State Change"]
    resources     = module.bot[each.key].alarm_arns
  })
}

resource "aws_cloudwatch_event_target" "slack" {
  for_each = local.slack_envs
  rule     = aws_cloudwatch_event_rule.slack[each.key].name
  arn      = var.slack_destination_arn
  role_arn = aws_iam_role.slack[0].arn
  input_transformer {
    input_paths = {
      alarm  = "$.detail.alarmName"
      state  = "$.detail.state.value"
      reason = "$.detail.state.reason"
    }
    input_template = "{\"text\": \"Currentbot ${each.key}: <alarm> is <state>: <reason>\"}"
  }
}

data "aws_partition" "this" {}
