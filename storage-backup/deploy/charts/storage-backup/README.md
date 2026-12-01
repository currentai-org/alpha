# storage-backup Helm Chart

Runs `storage-backup/backup.mjs` as a daily Kubernetes `CronJob` (`35 20 * * *` UTC) using an EKS IRSA `ServiceAccount` granted write-only `s3:PutObject` on `snapshots/*` (matching the write-once S3 bucket policy).

Sync via ArgoCD multi-source with a private values overlay specifying `image.tag`, `serviceAccount.irsaRoleArn`, `externalSecret.remoteKey`, and `backup.s3*`.
