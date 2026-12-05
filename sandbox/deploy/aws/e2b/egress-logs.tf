# Every outbound destination the host contacts, for the privacy notice's processor list. VPC flow logs
# give the addresses and ports; Route 53 Resolver query logs give the names the host looked up, which is what the
# list needs, since an address alone rarely says whose service it is. Both land in one private bucket and expire
# after 30 days.

data "aws_caller_identity" "this" {}

resource "aws_s3_bucket" "egress_logs" {
  bucket        = "${local.name}-egress-logs-${data.aws_caller_identity.this.account_id}"
  force_destroy = true # 30-day logs: copy out anything needed before a teardown
}

resource "aws_s3_bucket_public_access_block" "egress_logs" {
  bucket                  = aws_s3_bucket.egress_logs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "egress_logs" {
  bucket = aws_s3_bucket.egress_logs.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "egress_logs" {
  bucket = aws_s3_bucket.egress_logs.id
  rule {
    id     = "expire"
    status = "Enabled"
    filter {}
    expiration {
      days = 30
    }
  }
}

resource "aws_flow_log" "egress" {
  vpc_id                   = data.aws_security_group.e2b.vpc_id
  traffic_type             = "ALL"
  log_destination_type     = "s3"
  log_destination          = "${aws_s3_bucket.egress_logs.arn}/flow/"
  max_aggregation_interval = 60
  # Direction and the packet-level addresses, so a reply is not mistaken for a destination.
  log_format = "$${start} $${flow-direction} $${action} $${protocol} $${pkt-srcaddr} $${pkt-dstaddr} $${dstport} $${packets} $${bytes}"
}

# S3 as a query-log destination needs the same log-delivery bucket policy flow logs add for themselves; AWS adds it
# when the config is created by a principal allowed to write the bucket policy, which the apply role is.
resource "aws_route53_resolver_query_log_config" "egress" {
  name            = "${local.name}-egress"
  destination_arn = aws_s3_bucket.egress_logs.arn
}

resource "aws_route53_resolver_query_log_config_association" "egress" {
  resolver_query_log_config_id = aws_route53_resolver_query_log_config.egress.id
  resource_id                  = data.aws_security_group.e2b.vpc_id
}

output "egress_logs_bucket" {
  description = "Where flow logs (flow/) and DNS query logs (AWSLogs/) land, for the processor-list report."
  value       = aws_s3_bucket.egress_logs.bucket
}
