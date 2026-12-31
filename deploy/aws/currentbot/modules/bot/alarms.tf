# This bot's alarms, all to the account's alerts topic (the root's alerting.tf), and the log group its container writes
# to, so its logs outlive the host.

locals {
  ec2_action    = "arn:${data.aws_partition.this.partition}:automate:${var.region}:ec2"
  log_group     = "/currentbot/${var.env}"
  heartbeat_ns  = "Currentbot"
  alarm_actions = [var.alarm_topic_arn]
}

# The host's hardware or AWS's side of it failed: EC2 moves the instance, with its id, address and volumes, onto new
# hardware. Two minutes, not three, so it never races the reboot below (AWS's advice for the pair).
resource "aws_cloudwatch_metric_alarm" "system_check" {
  alarm_name          = "${local.name}-system-check"
  alarm_description   = "${local.bot}'s host failed its system status check; EC2 is recovering it onto new hardware."
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_System"
  dimensions          = { InstanceId = aws_instance.host.id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  alarm_actions       = concat(local.alarm_actions, ["${local.ec2_action}:recover"])
  ok_actions          = local.alarm_actions
}

# The instance itself stopped answering (a hung kernel, exhausted memory): a reboot, after three minutes.
resource "aws_cloudwatch_metric_alarm" "instance_check" {
  alarm_name          = "${local.name}-instance-check"
  alarm_description   = "${local.bot}'s host failed its instance status check; EC2 is rebooting it."
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_Instance"
  dimensions          = { InstanceId = aws_instance.host.id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  alarm_actions       = concat(local.alarm_actions, ["${local.ec2_action}:reboot"])
  ok_actions          = local.alarm_actions
}

# The data volume stopped answering. Neither a reboot nor a recovery fixes a volume, so this only notifies.
resource "aws_cloudwatch_metric_alarm" "ebs_check" {
  alarm_name          = "${local.name}-attached-ebs-check"
  alarm_description   = "${local.bot}'s host cannot reach an attached volume (the data volume or its root)."
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_AttachedEBS"
  dimensions          = { InstanceId = aws_instance.host.id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# A daily snapshot of the data volume failed (README, Snapshots). DLM reports only events, so an hour with none is no
# failure.
resource "aws_cloudwatch_metric_alarm" "snapshot_failed" {
  alarm_name          = "${local.name}-snapshot-failed"
  alarm_description   = "The DLM policy that snapshots ${local.bot}'s data volume failed to create a snapshot."
  namespace           = "AWS/EBS"
  metric_name         = "SnapshotsCreateFailed"
  dimensions          = { DLMPolicyId = aws_dlm_lifecycle_policy.data.id }
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
}

# The heartbeat: the host reports its container's health verdict once a minute (host-setup.sh.tftpl, <bot>-beat). Five
# minutes without a healthy one, or without any report at all (host down, network cut, timer dead), is an alarm. A
# release passes through a couple of starting minutes, which stay under five.
resource "aws_cloudwatch_metric_alarm" "heartbeat" {
  alarm_name          = "${local.name}-heartbeat"
  alarm_description   = "${local.bot} has not been healthy for five minutes, or its host stopped reporting."
  namespace           = local.heartbeat_ns
  metric_name         = "Healthy"
  dimensions          = { Bot = local.bot }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# The container's output, sent by Docker's awslogs driver. Thirty days: long enough to read an incident back, short
# enough that Slack text the bot logs does not pile up.
resource "aws_cloudwatch_log_group" "bot" {
  name              = local.log_group
  retention_in_days = 30
}

# A reply the guard cut for copying another ticket's text. The guard logs each cut at ERROR under a fixed prefix
# (currentbot's guard.py, WITHHELD_LOG), naming the tickets and never their text; this counts those lines, and any one
# in five minutes alarms, so a withhold reaches the alerts channel instead of passing as an answer.
resource "aws_cloudwatch_log_metric_filter" "withheld" {
  name           = "${local.name}-withheld"
  log_group_name = aws_cloudwatch_log_group.bot.name
  pattern        = "\"currentbot_guard: WITHHELD copied text of another ticket:\""
  metric_transformation {
    name          = "${local.name}-withheld"
    namespace     = local.heartbeat_ns
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "withheld" {
  alarm_name          = "${local.name}-withheld"
  alarm_description   = "${local.bot}'s guard cut text copied from another ticket out of a reply; the draft is in withheld.jsonl."
  namespace           = local.heartbeat_ns
  metric_name         = aws_cloudwatch_log_metric_filter.withheld.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# The weekday brief was due and did not go out. The bot logs each failure at ERROR under a fixed prefix (currentbot's
# brief.py, NOT_SENT) and tries again until 16:00 Pacific, except after a restart cut the sending off, so one alarm
# covers a morning's failures. Without it the person sees no message and takes it for a day with nothing to say. No
# ok_actions: the alarm ends when the tries do, sent or not.
resource "aws_cloudwatch_log_metric_filter" "brief_not_sent" {
  name           = "${local.name}-brief-not-sent"
  log_group_name = aws_cloudwatch_log_group.bot.name
  pattern        = "\"currentbot_slack: weekday brief not sent:\""
  metric_transformation {
    name          = "${local.name}-brief-not-sent"
    namespace     = local.heartbeat_ns
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "brief_not_sent" {
  alarm_name          = "${local.name}-brief-not-sent"
  alarm_description   = "${local.bot} could not send the weekday brief; its log names the kind of error."
  namespace           = local.heartbeat_ns
  metric_name         = aws_cloudwatch_log_metric_filter.brief_not_sent.metric_transformation[0].name
  statistic           = "Sum"
  period              = 1800
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
}

# A backstop, not the control: the container's console carries warnings and errors only, and the bot's own lines name
# an exception's class, not its text. Upstream Hermes logs up to 500 characters of a failed turn's error detail
# (gateway/run.py) and a few exception strings, which could in principle quote an address. CloudWatch masks any email
# address at ingest; reading one unmasked takes logs:Unmask, an administrator's permission, not the host's.
resource "aws_cloudwatch_log_data_protection_policy" "bot" {
  log_group_name = aws_cloudwatch_log_group.bot.name
  policy_document = jsonencode({
    Name    = "${local.name}-mask-emails"
    Version = "2021-06-01"
    Statement = [
      {
        Sid            = "Audit"
        DataIdentifier = ["arn:${data.aws_partition.this.partition}:dataprotection::aws:data-identifier/EmailAddress"]
        Operation      = { Audit = { FindingsDestination = {} } }
      },
      {
        Sid            = "Mask"
        DataIdentifier = ["arn:${data.aws_partition.this.partition}:dataprotection::aws:data-identifier/EmailAddress"]
        Operation      = { Deidentify = { MaskConfig = {} } }
      },
    ]
  })
}

# What the host's role adds for the two: write its own log group's streams, and put metrics in the heartbeat's
# namespace only.
resource "aws_iam_role_policy" "observe" {
  name = "${local.name}-observe"
  role = aws_iam_role.host.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.bot.arn}:log-stream:*"
      },
      {
        Effect    = "Allow"
        Action    = "cloudwatch:PutMetricData"
        Resource  = "*"
        Condition = { StringEquals = { "cloudwatch:namespace" = local.heartbeat_ns } }
      },
    ]
  })
}
