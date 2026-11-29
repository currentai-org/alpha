# The snapshot bucket: versioned, SSE-S3, public
# access blocked, snapshots expiring after var.retention_days.
#
# The only writer is the backup host's role (compute.tf), allowed PutObject under snapshots/ and nothing else: it
# cannot list, read or delete what is already there. The bucket policy refuses any PutObject under snapshots/ that
# lacks If-None-Match, so no credential, the host's included, can replace a snapshot already written; a leaked one can
# add files but never erase or overwrite a backup. Admins of this account can still delete, unless object_lock_days
# turns on S3 Object Lock in governance mode: then a version cannot be deleted before its lock ends without
# s3:BypassGovernanceRetention. Object Lock is chosen when the bucket is created, and every PUT into a locked bucket
# carries a checksum (the deploy output's checksum, which render-env.mjs passes to the job).

resource "aws_s3_bucket" "backup" {
  bucket              = "${local.name}-${data.aws_caller_identity.this.account_id}"
  object_lock_enabled = var.object_lock_days > 0
  lifecycle {
    prevent_destroy = true # the only copy of people's files outside the primary store
  }
}

resource "aws_s3_bucket_object_lock_configuration" "backup" {
  count      = var.object_lock_days > 0 ? 1 : 0
  bucket     = aws_s3_bucket.backup.id
  depends_on = [aws_s3_bucket_versioning.backup]
  rule {
    default_retention {
      mode = "GOVERNANCE"
      days = var.object_lock_days
    }
  }
}

resource "aws_s3_bucket_public_access_block" "backup" {
  bucket                  = aws_s3_bucket.backup.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "backup" {
  bucket = aws_s3_bucket.backup.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "backup" {
  bucket = aws_s3_bucket.backup.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "backup" {
  bucket = aws_s3_bucket.backup.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "backup" {
  bucket     = aws_s3_bucket.backup.id
  depends_on = [aws_s3_bucket_versioning.backup]

  rule {
    id     = "expire-snapshots"
    status = "Enabled"
    filter {}
    expiration {
      days = var.retention_days
    }
    noncurrent_version_expiration {
      noncurrent_days = 7
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }

  rule {
    id     = "clean-delete-markers"
    status = "Enabled"
    filter {}
    expiration {
      expired_object_delete_marker = true
    }
  }
}

# Plain HTTP is refused outright; the job only ever uses the HTTPS endpoint. Under snapshots/, a PutObject without
# If-None-Match is refused for every principal, so a write can only create a key, never replace one (AWS, "Enforce
# conditional writes on Amazon S3 buckets"). The job sends If-None-Match: * and treats S3's 412 as already written.
# The job uploads in one PutObject, never multipart, so the CreateMultipartUpload exemption AWS's example carries is
# not needed; CopyObject into snapshots/ is refused as a consequence, which nothing does.
resource "aws_s3_bucket_policy" "backup" {
  bucket     = aws_s3_bucket.backup.id
  depends_on = [aws_s3_bucket_public_access_block.backup]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "TlsOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.backup.arn, "${aws_s3_bucket.backup.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "SnapshotsAreWriteOnce"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.backup.arn}/snapshots/*"
        Condition = { Null = { "s3:if-none-match" = "true" } }
      },
    ]
  })
}
