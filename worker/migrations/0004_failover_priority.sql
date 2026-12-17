ALTER TABLE routing_services
ADD COLUMN failover_priority INTEGER NOT NULL DEFAULT 0;
