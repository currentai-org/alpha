# People's files (CUSTODIAL_STORAGE_BACKEND=s3), with var.files = "s3" (the default). With "external" none of this
# exists and the app keeps the file backend its env names. Versioned, so a deleted or overwritten file can be brought back for
# 30 days; private; TLS only. The app reaches it with the host's instance role, so there is no access key to keep.

resource "aws_s3_bucket" "files" {
  count         = local.s3 ? 1 : 0
  bucket        = "${local.name}-files-${data.aws_caller_identity.this.account_id}"
  force_destroy = var.disposable
}

resource "aws_s3_bucket_public_access_block" "files" {
  count                   = local.s3 ? 1 : 0
  bucket                  = aws_s3_bucket.files[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "files" {
  count  = local.s3 ? 1 : 0
  bucket = aws_s3_bucket.files[0].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "files" {
  count      = local.s3 ? 1 : 0
  bucket     = aws_s3_bucket.files[0].id
  depends_on = [aws_s3_bucket_versioning.files]
  rule {
    id     = "expire-old-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 2
    }
  }
}

resource "aws_s3_bucket_policy" "files" {
  count      = local.s3 ? 1 : 0
  bucket     = aws_s3_bucket.files[0].id
  depends_on = [aws_s3_bucket_public_access_block.files]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "TlsOnly"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.files[0].arn, "${aws_s3_bucket.files[0].arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

moved {
  from = aws_s3_bucket.files
  to   = aws_s3_bucket.files[0]
}

moved {
  from = aws_s3_bucket_public_access_block.files
  to   = aws_s3_bucket_public_access_block.files[0]
}

moved {
  from = aws_s3_bucket_versioning.files
  to   = aws_s3_bucket_versioning.files[0]
}

moved {
  from = aws_s3_bucket_lifecycle_configuration.files
  to   = aws_s3_bucket_lifecycle_configuration.files[0]
}

moved {
  from = aws_s3_bucket_policy.files
  to   = aws_s3_bucket_policy.files[0]
}
