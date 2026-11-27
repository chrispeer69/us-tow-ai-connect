alter table tenant_credentials
  add column if not exists automatic_sms_enabled boolean,
  add column if not exists ghl_bridge_enabled boolean;
