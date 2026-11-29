# RDS Postgres in the private subnets, with var.database = "rds" (the default). With "external" none of this
# exists and the app uses the DATABASE_URL its env carries. RDS generates the password and keeps it in Secrets Manager
# (manage_master_user_password), so it is never in state, a variable or this repository; the host reads it at start.
# TLS is required by the engine (rds.force_ssl is on by default from Postgres 15) and the app verifies the
# certificate against RDS's own bundle (host-setup.sh.tftpl).

resource "aws_db_subnet_group" "this" {
  count      = local.rds ? 1 : 0
  name       = local.name
  subnet_ids = aws_subnet.db[*].id
}

resource "aws_db_instance" "this" {
  count                       = local.rds ? 1 : 0
  identifier                  = local.name
  engine                      = "postgres"
  engine_version              = var.postgres_version
  instance_class              = var.db_instance_class
  allocated_storage           = var.db_storage_gb
  storage_type                = "gp3"
  storage_encrypted           = true
  db_name                     = "alpha"
  username                    = "alpha"
  manage_master_user_password = true
  db_subnet_group_name        = aws_db_subnet_group.this[0].name
  vpc_security_group_ids      = [aws_security_group.db[0].id]
  publicly_accessible         = false
  multi_az                    = false
  backup_retention_period     = var.db_backup_days
  copy_tags_to_snapshot       = true
  auto_minor_version_upgrade  = true
  deletion_protection         = !var.disposable
  skip_final_snapshot         = var.disposable
  final_snapshot_identifier   = var.disposable ? null : "${local.name}-final"
}

moved {
  from = aws_db_subnet_group.this
  to   = aws_db_subnet_group.this[0]
}

moved {
  from = aws_db_instance.this
  to   = aws_db_instance.this[0]
}
