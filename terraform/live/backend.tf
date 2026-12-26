terraform {
  backend "gcs" {
    # scripts/terraform-live.sh names the bucket, because each project has its own.
    prefix = "live"
  }
}
