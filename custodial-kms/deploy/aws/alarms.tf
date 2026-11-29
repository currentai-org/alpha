# Every change that could end or widen access to the custodial keys reaches a person: deleting or disabling the key
# strands every sealed file, and a policy change or a grant can open Decrypt to someone new. EventBridge receives these
# as CloudTrail management events in the key's region (README.md says how to confirm the account delivers them).
resource "aws_sns_topic" "key_changes" {
  name = "${local.name}-key-changes"
}

resource "aws_sns_topic_subscription" "key_changes" {
  count     = var.alarm_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.key_changes.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

resource "aws_cloudwatch_event_rule" "key_changes" {
  name        = "${local.name}-key-changes"
  description = "ScheduleKeyDeletion, DisableKey, PutKeyPolicy or CreateGrant on the ${var.stack} custodial key"
  event_pattern = jsonencode({
    source        = ["aws.kms"]
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      eventSource = ["kms.amazonaws.com"]
      eventName   = ["ScheduleKeyDeletion", "DisableKey", "PutKeyPolicy", "CreateGrant"]
      resources   = { ARN = [aws_kms_key.custodial.arn] }
    }
  })
}

resource "aws_cloudwatch_event_target" "key_changes" {
  rule = aws_cloudwatch_event_rule.key_changes.name
  arn  = aws_sns_topic.key_changes.arn
}

data "aws_iam_policy_document" "key_changes_topic" {
  statement {
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.key_changes.arn]
    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }
    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [aws_cloudwatch_event_rule.key_changes.arn]
    }
  }
}

resource "aws_sns_topic_policy" "key_changes" {
  arn    = aws_sns_topic.key_changes.arn
  policy = data.aws_iam_policy_document.key_changes_topic.json
}
