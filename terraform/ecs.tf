resource "aws_ecs_cluster" "main" {
  name = "api-cluster"
}

resource "aws_ecs_task_definition" "api" {
  family                   = "api-task"
  network_mode             = "awsvpc" # Required for Fargate
  requires_compatibilities = ["FARGATE"]
  cpu                      = "256" # 0.25 vCPU
  memory                   = "512" # 0.5 GB

  container_definitions = jsonencode([{
    name  = "api"
    image = "340627406965.dkr.ecr.us-east-1.amazonaws.com/zkpay.api:latest"
    portMappings = [{
      containerPort = 3990
      hostPort      = 3990
    }]
    environment = [
      {
        name  = "DATABASE_URL"
        value = "postgres://${var.db_username}:${var.db_password}@${aws_db_instance.main.endpoint}/api"
      },
      {
        name  = "REDIS_URL"
        value = var.redis_url
      },
      {
        name  = "NODE_ENV"
        value = "production"
      }
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.api.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "api"
      }
    }
  }])

  execution_role_arn = aws_iam_role.ecs_task_execution_role.arn # Reference the role from iam.tf

  depends_on = [aws_cloudwatch_log_group.api]
}

resource "aws_ecs_service" "api" {
  name            = "api-service"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.api.arn
  desired_count   = 2
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.ecs.id]
    assign_public_ip = true # Required for Fargate in public subnets
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.main.arn
    container_name   = "api"
    container_port   = 3990
  }

  depends_on = [aws_lb_listener.https]
}
