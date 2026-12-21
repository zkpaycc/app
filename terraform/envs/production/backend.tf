terraform {
  backend "gcs" {
    # Pass `-backend-config="bucket=<state-bucket-from-bootstrap>"` during `terraform init`.
    prefix = "envs/production"
  }
}
