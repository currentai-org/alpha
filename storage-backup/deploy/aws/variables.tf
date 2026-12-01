variable "stack" {
  description = "Which stack this is: production, or rehearsal (a full apply in a scratch account, copying the preview store's test files). Each has a workspace of its own; preview is retired."
  type        = string
  default     = "preview"
  validation {
    condition     = contains(["preview", "production", "rehearsal"], var.stack)
    error_message = "stack is production or rehearsal."
  }
}

variable "region" {
  description = "Where the snapshots live. EU, as the files they copy are."
  type        = string
  default     = "eu-central-1"
}

variable "retention_days" {
  description = "Days a snapshot is kept. A person's deletion, or an erasure request, is complete in the backups when the last snapshot holding the file expires, plus the 7 days a superseded object version is kept (bucket.tf), so the privacy notice states this number plus 7."
  type        = number
  default     = 30
}

variable "object_lock_days" {
  description = "Days S3 Object Lock holds each snapshot version in governance mode. 0 leaves Object Lock off. Set it at the first apply: on an existing bucket the provider plans a replacement, which prevent_destroy refuses. Governance mode stops an admin of this account deleting a version unless they also pass s3:BypassGovernanceRetention; at most retention_days, so a person's erasure still completes when the last snapshot expires."
  type        = number
  default     = 0
  validation {
    condition     = var.object_lock_days >= 0 && var.object_lock_days <= var.retention_days && floor(var.object_lock_days) == var.object_lock_days
    error_message = "object_lock_days is a whole number from 0 (off) to retention_days."
  }
}

variable "schedule" {
  description = "systemd OnCalendar expression for the run, in UTC."
  type        = string
  default     = "*-*-* 20:35:00 UTC"
}

variable "instance_type" {
  description = "The job host. One file is held in memory at a time, so the job fits in 256 MB. t4g.micro (2 vCPU, 1 GiB, arm64) leaves room for Docker and the image build."
  type        = string
  default     = "t4g.micro"
}

variable "vpc_cidr" {
  description = "This stack's VPC. Nothing peers with it, so any private range works."
  type        = string
  default     = "10.30.0.0/24"
}

variable "ami" {
  description = "Host image. Empty reads Amazon Linux 2023's current image for the instance type's architecture at plan time; a running instance ignores later changes (replace it on purpose)."
  type        = string
  default     = ""
}

variable "extra_tags" {
  description = "Tags an organization's tag policy requires (owner, cost centre), added to every resource. project and stack are fixed: IAM conditions match them."
  type        = map(string)
  default     = {}
}

variable "permissions_boundary_arn" {
  description = "A permissions boundary the organization requires on every role, or null."
  type        = string
  default     = null
}

variable "iam_path" {
  description = "The path the roles are created under."
  type        = string
  default     = "/"
}
