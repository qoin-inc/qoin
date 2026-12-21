BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.system_usage_bank_account
  ALTER COLUMN bank_name DROP NOT NULL,
  ALTER COLUMN bank_branch_name DROP NOT NULL,
  ALTER COLUMN bank_account_type DROP NOT NULL,
  ALTER COLUMN bank_account_number DROP NOT NULL,
  ALTER COLUMN bank_account_holder DROP NOT NULL,
  ADD CONSTRAINT system_usage_bank_account_details_complete_check CHECK (
    num_nonnulls(bank_name, bank_branch_name, bank_account_type, bank_account_number, bank_account_holder) = 5
    OR num_nonnulls(bank_name, bank_branch_name, bank_account_type, bank_account_number, bank_account_holder, bank_code, bank_branch_code) = 0
  );

INSERT INTO public.system_usage_bank_account (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

COMMIT;
