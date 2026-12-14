BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.system_usage_billings ADD COLUMN linked_account_cutoff_at timestamptz;

CREATE TABLE public.system_usage_linked_account_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  neighborhood_id bigint,
  recorded_at timestamptz NOT NULL,
  delta bigint NOT NULL
);
-- A null neighborhood marks when history began, even if no accounts were linked.
CREATE UNIQUE INDEX system_usage_linked_account_changes_baseline_idx
  ON public.system_usage_linked_account_changes ((neighborhood_id IS NULL))
  WHERE neighborhood_id IS NULL;

ALTER TABLE public.system_usage_linked_account_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.system_usage_linked_account_changes FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.system_usage_roster_linked_count(roster public.resident_rosters)
RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$
  SELECT CASE WHEN (roster).withdrawal_status = 'withdrawn' THEN 0 ELSE
    (NULLIF((roster).user_auth_id::text, '') IS NOT NULL)::integer
    + (NULLIF((roster).family_user_auth_id_1::text, '') IS NOT NULL
       AND (roster).family_withdrawal_status_1 IS DISTINCT FROM 'withdrawn')::integer
    + (NULLIF((roster).family_user_auth_id_2::text, '') IS NOT NULL
       AND (roster).family_withdrawal_status_2 IS DISTINCT FROM 'withdrawn')::integer
    END;
$$;

CREATE FUNCTION public.system_usage_record_linked_account_change()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  changed_at timestamptz := clock_timestamp();
  old_count integer := 0;
  new_count integer := 0;
  old_town bigint;
  new_town bigint;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_town := OLD.neighborhood_id;
    old_count := public.system_usage_roster_linked_count(OLD);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_town := NEW.neighborhood_id;
    new_count := public.system_usage_roster_linked_count(NEW);
  END IF;

  IF old_town IS NOT DISTINCT FROM new_town THEN
    IF new_town IS NOT NULL AND new_count <> old_count THEN
      INSERT INTO public.system_usage_linked_account_changes (neighborhood_id, recorded_at, delta)
      VALUES (new_town, changed_at, new_count - old_count);
    END IF;
  ELSE
    IF old_town IS NOT NULL AND old_count <> 0 THEN
      INSERT INTO public.system_usage_linked_account_changes (neighborhood_id, recorded_at, delta)
      VALUES (old_town, changed_at, -old_count);
    END IF;
    IF new_town IS NOT NULL AND new_count <> 0 THEN
      INSERT INTO public.system_usage_linked_account_changes (neighborhood_id, recorded_at, delta)
      VALUES (new_town, changed_at, new_count);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.system_usage_roster_linked_count(public.resident_rosters) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.system_usage_record_linked_account_change() FROM PUBLIC, anon, authenticated, service_role;

-- Keep roster writes out between reading the baseline and installing the trigger.
LOCK TABLE public.resident_rosters IN SHARE ROW EXCLUSIVE MODE;

WITH baseline AS (
  INSERT INTO public.system_usage_linked_account_changes (neighborhood_id, recorded_at, delta)
  VALUES (NULL, clock_timestamp(), 0)
  RETURNING recorded_at
)
INSERT INTO public.system_usage_linked_account_changes (neighborhood_id, recorded_at, delta)
SELECT roster.neighborhood_id, baseline.recorded_at, sum(public.system_usage_roster_linked_count(roster))
FROM public.resident_rosters AS roster CROSS JOIN baseline
WHERE roster.neighborhood_id IS NOT NULL
GROUP BY roster.neighborhood_id, baseline.recorded_at
HAVING sum(public.system_usage_roster_linked_count(roster)) <> 0;

CREATE TRIGGER system_usage_record_linked_account_change
  AFTER INSERT OR UPDATE OR DELETE ON public.resident_rosters
  FOR EACH ROW EXECUTE FUNCTION public.system_usage_record_linked_account_change();

CREATE FUNCTION public.system_usage_linked_account_counts_at(p_cutoff timestamptz)
RETURNS TABLE(neighborhood_id bigint, linked_count bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF p_cutoff IS NULL OR p_cutoff > clock_timestamp() THEN
    RAISE EXCEPTION '15日終了時点の接続数は、締め時刻の経過後に集計できます。';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.system_usage_linked_account_changes AS change
    WHERE change.neighborhood_id IS NULL AND change.recorded_at < p_cutoff
  ) THEN
    RAISE EXCEPTION '指定月の締め時点より前にLINE連携数の記録が開始されていません。';
  END IF;

  -- Wait for in-flight roster changes before reading the cutoff totals.
  LOCK TABLE public.resident_rosters IN SHARE MODE;
  RETURN QUERY
    SELECT change.neighborhood_id, sum(change.delta)::bigint
    FROM public.system_usage_linked_account_changes AS change
    WHERE change.neighborhood_id IS NOT NULL AND change.recorded_at < p_cutoff
    GROUP BY change.neighborhood_id;
END;
$$;

REVOKE ALL ON FUNCTION public.system_usage_linked_account_counts_at(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.system_usage_linked_account_counts_at(timestamptz) TO service_role;

COMMIT;
