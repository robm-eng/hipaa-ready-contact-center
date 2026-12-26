-- Fictional patient records for patient scheduling and billing messages.
-- Consent and STOP opt-out are stored on the patient record.
create table if not exists patient_records (
  id text primary key,
  label text not null,
  phone_number text not null unique,
  sms_consent boolean not null default false,
  opted_out boolean not null default false,
  opted_out_at text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create index if not exists patient_records_phone_idx on patient_records (phone_number);
create index if not exists message_threads_patient_idx on message_threads (patient_id);
