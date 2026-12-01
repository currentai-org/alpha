variable "region" {
  type    = string
  default = "eu-central-1"
}

variable "vpc_cidr" {
  description = "The bot's own VPC. Nothing peers with it, so it only has to differ from networks you might peer later."
  type        = string
  default     = "10.50.0.0/24"
}

variable "instance_type" {
  description = "x86_64, because release.sh ships an amd64 image. 2 GiB: the container is capped at 1 GiB and runs near 100 MB."
  type        = string
  default     = "t3.small"
}

variable "data_gb" {
  description = "The encrypted volume that holds HERMES_HOME: sessions, the session database and the guard's ledger."
  type        = number
  default     = 5
}

variable "ami" {
  description = "Empty: the newest Amazon Linux 2023 for x86_64 at the first apply, then kept (a new one is a -replace)."
  type        = string
  default     = ""
}

variable "extra_tags" {
  type    = map(string)
  default = {}
}

variable "permissions_boundary_arn" {
  description = "A permissions boundary the organization requires on every role, or null."
  type        = string
  default     = null
}

variable "iam_path" {
  description = "The path the organization requires on every role (docs/aws-org-standup.md, <guardrail-args>)."
  type        = string
  default     = "/"
}
