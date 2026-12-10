BEGIN;

CREATE TABLE public.system_usage_line_push_dispatches (
  id uuid PRIMARY KEY,
  neighborhood_id bigint NOT NULL REFERENCES public.neighborhoods(id),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  accepted_by_month jsonb NOT NULL DEFAULT '{}'::jsonb
);

ALTER TABLE public.system_usage_line_push_dispatches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.system_usage_line_push_dispatches FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.system_usage_line_push_dispatches TO service_role;

CREATE INDEX system_usage_line_push_dispatches_pending_idx
  ON public.system_usage_line_push_dispatches (started_at) WHERE completed_at IS NULL;
CREATE INDEX system_usage_line_push_dispatches_month_idx
  ON public.system_usage_line_push_dispatches USING gin (accepted_by_month);

CREATE FUNCTION public.system_usage_line_push_counts(p_month text, p_month_end timestamptz)
RETURNS TABLE(neighborhood_id bigint, accepted_count bigint)
LANGUAGE plpgsql STABLE SET search_path = ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.system_usage_line_push_dispatches AS dispatch
    WHERE dispatch.completed_at IS NULL AND dispatch.started_at < p_month_end
  ) THEN
    RAISE EXCEPTION '未確定のLINE送信実績があります。実績を照合してから請求処理を再実行してください。';
  END IF;

  RETURN QUERY
    SELECT dispatch.neighborhood_id, sum((dispatch.accepted_by_month ->> p_month)::integer)
    FROM public.system_usage_line_push_dispatches AS dispatch
    WHERE dispatch.completed_at IS NOT NULL AND dispatch.accepted_by_month ? p_month
    GROUP BY dispatch.neighborhood_id;
END;
$$;

REVOKE ALL ON FUNCTION public.system_usage_line_push_counts(text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.system_usage_line_push_counts(text, timestamptz) TO service_role;

COMMIT;
