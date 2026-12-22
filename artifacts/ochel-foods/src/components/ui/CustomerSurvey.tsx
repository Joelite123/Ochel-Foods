import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { useCart } from "@/contexts/CartContext";
import { supabase } from "@/lib/supabase";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "sonner";

type SurveyAudience = "everyone" | "new" | "returning";
type SurveyTrigger = "on_load" | "after_delay" | "first_add_to_cart" | "after_order";
type QuestionType = "single" | "multiple" | "rating" | "text";

type Survey = {
  id: string;
  title: string;
  intro_text: string | null;
  starts_at: string | null;
  ends_at: string | null;
  audience: SurveyAudience;
  trigger: SurveyTrigger;
  delay_seconds: number;
  reshow_after_days: number | null;
};

type SurveyQuestion = {
  id: string;
  survey_id: string;
  position: number;
  question_text: string;
  type: QuestionType;
  options: string[];
  is_required: boolean;
};

type Answer = string | string[];

const ORDER_PLACED_EVENT = "ochel-order-placed";
const CHECKOUT_STARTED_EVENT = "ochel-checkout-started";
const CHECKOUT_FINISHED_EVENT = "ochel-checkout-finished";

function wasRecentlyDismissed(survey: Survey) {
  const dismissedAt = localStorage.getItem(`survey_${survey.id}`);
  if (!dismissedAt) return false;
  if (survey.reshow_after_days === null) return true;
  const timestamp = Number(dismissedAt);
  if (!Number.isFinite(timestamp)) return true;
  return Date.now() - timestamp < survey.reshow_after_days * 24 * 60 * 60 * 1000;
}

function getVisitorId() {
  const key = "survey_visitor_id";
  let visitorId = localStorage.getItem(key);
  if (!visitorId) {
    visitorId = crypto.randomUUID();
    localStorage.setItem(key, visitorId);
  }
  return visitorId;
}

export default function CustomerSurvey() {
  const { user, isLoading: authLoading } = useAuth();
  const { items, isCartOpen } = useCart();
  const [surveys, setSurveys] = useState<Survey[]>([]);
  const [questions, setQuestions] = useState<SurveyQuestion[]>([]);
  const [readySurveyIds, setReadySurveyIds] = useState<Set<string>>(new Set());
  const [currentSurveyId, setCurrentSurveyId] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [saving, setSaving] = useState(false);
  const [checkoutActive, setCheckoutActive] = useState(false);
  const shownSurveyIds = useRef(new Set<string>());
  const previousItemCount = useRef(items.length);
  const currentSurvey = surveys.find((survey) => survey.id === currentSurveyId) ?? null;

  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;

    const loadSurveys = async () => {
      try {
        const { data, error } = await supabase
          .from("surveys")
          .select("*")
          .eq("is_active", true)
          .order("created_at", { ascending: false });
        if (error) throw error;

        const now = Date.now();
        const activeSurveys = ((data ?? []) as Survey[]).filter((survey) =>
          (!survey.starts_at || new Date(survey.starts_at).getTime() <= now) &&
          (!survey.ends_at || new Date(survey.ends_at).getTime() >= now)
        );
        if (activeSurveys.length === 0) return;

        let returning = localStorage.getItem("ochel_ordered") === "1";
        if (user && !returning && activeSurveys.some((survey) => survey.audience !== "everyone")) {
          const { data: orders, error: ordersError } = await supabase
            .from("orders")
            .select("id")
            .eq("user_id", user.id)
            .neq("status", "cancelled")
            .limit(1);
          if (ordersError) throw ordersError;
          returning = Boolean(orders?.length);
        }

        const audienceSurveys = activeSurveys.filter((survey) =>
          survey.audience === "everyone" ||
          (survey.audience === "returning" && returning) ||
          (survey.audience === "new" && !returning)
        );
        if (audienceSurveys.length === 0) return;

        const { data: questionData, error: questionsError } = await supabase
          .from("survey_questions")
          .select("*")
          .in("survey_id", audienceSurveys.map((survey) => survey.id))
          .order("position");
        if (questionsError) throw questionsError;
        if (cancelled) return;

        setSurveys(audienceSurveys);
        setQuestions(((questionData ?? []) as SurveyQuestion[]).map((question) => ({
          ...question,
          options: Array.isArray(question.options) ? question.options : [],
        })));
      } catch (error: unknown) {
        console.error("[CustomerSurvey] Could not load surveys:", error);
      }
    };

    void loadSurveys();
    return () => { cancelled = true; };
  }, [authLoading, user?.id]);

  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    const readyOnLoad = new Set<string>();

    for (const survey of surveys) {
      if (survey.trigger === "on_load") readyOnLoad.add(survey.id);
      if (survey.trigger === "after_delay") {
        timers.push(setTimeout(() => {
          setReadySurveyIds((current) => new Set(current).add(survey.id));
        }, Math.max(0, survey.delay_seconds) * 1000));
      }
    }

    if (readyOnLoad.size) {
      setReadySurveyIds((current) => new Set([...current, ...readyOnLoad]));
    }
    return () => timers.forEach(clearTimeout);
  }, [surveys]);

  useEffect(() => {
    if (previousItemCount.current === 0 && items.length > 0) {
      setReadySurveyIds((current) => {
        const ready = new Set(current);
        for (const survey of surveys) {
          if (survey.trigger === "first_add_to_cart") ready.add(survey.id);
        }
        return ready;
      });
    }
    previousItemCount.current = items.length;
  }, [items.length, surveys]);

  useEffect(() => {
    const handleOrderPlaced = () => {
      setReadySurveyIds((current) => {
        const ready = new Set(current);
        for (const survey of surveys) {
          if (survey.trigger === "after_order") ready.add(survey.id);
        }
        return ready;
      });
    };
    const handleCheckoutStarted = () => setCheckoutActive(true);
    const handleCheckoutFinished = () => setCheckoutActive(false);

    window.addEventListener(ORDER_PLACED_EVENT, handleOrderPlaced);
    window.addEventListener(CHECKOUT_STARTED_EVENT, handleCheckoutStarted);
    window.addEventListener(CHECKOUT_FINISHED_EVENT, handleCheckoutFinished);
    return () => {
      window.removeEventListener(ORDER_PLACED_EVENT, handleOrderPlaced);
      window.removeEventListener(CHECKOUT_STARTED_EVENT, handleCheckoutStarted);
      window.removeEventListener(CHECKOUT_FINISHED_EVENT, handleCheckoutFinished);
    };
  }, [surveys]);

  useEffect(() => {
    if (currentSurveyId || isCartOpen || checkoutActive) return;
    const nextSurvey = surveys.find((survey) =>
      readySurveyIds.has(survey.id) &&
      !shownSurveyIds.current.has(survey.id) &&
      !wasRecentlyDismissed(survey) &&
      questions.some((question) => question.survey_id === survey.id)
    );
    if (!nextSurvey) return;

    shownSurveyIds.current.add(nextSurvey.id);
    setCurrentSurveyId(nextSurvey.id);
    setAnswers({});
  }, [checkoutActive, currentSurveyId, isCartOpen, questions, readySurveyIds, surveys]);

  const dismissSurvey = () => {
    if (!currentSurvey) return;
    localStorage.setItem(`survey_${currentSurvey.id}`, String(Date.now()));
    setCurrentSurveyId(null);
  };

  const submitSurvey = async () => {
    if (!currentSurvey) return;
    const surveyQuestions = questions.filter((question) => question.survey_id === currentSurvey.id);
    const missingAnswer = surveyQuestions.some((question) => {
      if (!question.is_required) return false;
      const answer = answers[question.id];
      return Array.isArray(answer) ? answer.length === 0 : !answer?.trim();
    });
    if (missingAnswer) {
      toast.error("Please answer the required questions.");
      return;
    }

    setSaving(true);
    try {
      const { error } = await supabase.from("survey_responses").insert({
        survey_id: currentSurvey.id,
        visitor_id: getVisitorId(),
        user_id: user?.id ?? null,
        answers,
      });
      if (error) throw error;

      localStorage.setItem(`survey_${currentSurvey.id}`, String(Date.now()));
      setCurrentSurveyId(null);
      toast.success("Thank you for your feedback!");
    } catch (error: unknown) {
      console.error("[CustomerSurvey] Could not save response:", error);
      toast.error("Could not save your response. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={Boolean(currentSurvey) && !isCartOpen && !checkoutActive}
      onOpenChange={(open) => { if (!open) dismissSurvey(); }}
    >
      {currentSurvey && (
        <DialogContent className="max-h-[85vh] overflow-y-auto rounded-2xl border-0 font-[Montserrat]">
          <div className="space-y-4">
            <div className="pr-6">
              <DialogTitle className="font-chewy text-xl text-gray-800">
                {currentSurvey.title}
              </DialogTitle>
              {currentSurvey.intro_text && (
                <p className="mt-2 text-sm text-gray-500">{currentSurvey.intro_text}</p>
              )}
            </div>

            {questions
              .filter((question) => question.survey_id === currentSurvey.id)
              .map((question) => (
                <fieldset key={question.id} className="space-y-2">
                  <legend className="text-sm font-semibold text-gray-700">
                    {question.question_text}{question.is_required ? " *" : ""}
                  </legend>
                  {question.type === "text" ? (
                    <textarea
                      value={typeof answers[question.id] === "string" ? answers[question.id] : ""}
                      onChange={(event) => setAnswers((current) => ({
                        ...current,
                        [question.id]: event.target.value,
                      }))}
                      rows={3}
                      className="w-full resize-none rounded-xl border-2 border-gray-200 px-3 py-2 text-sm focus:border-[#E8192C] focus:outline-none"
                    />
                  ) : question.type === "rating" ? (
                    <div className="flex gap-2">
                      {(question.options.length ? question.options : ["1", "2", "3", "4", "5"]).map((option) => (
                        <button
                          key={option}
                          type="button"
                          aria-pressed={answers[question.id] === option}
                          onClick={() => setAnswers((current) => ({ ...current, [question.id]: option }))}
                          className={`h-10 w-10 rounded-full border text-sm font-bold ${
                            answers[question.id] === option
                              ? "border-[#E8192C] bg-[#E8192C] text-white"
                              : "border-gray-200 text-gray-600 hover:border-[#E8192C]"
                          }`}
                        >
                          {option}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {question.options.map((option) => {
                        const selected = answers[question.id];
                        const checked = question.type === "multiple"
                          ? Array.isArray(selected) && selected.includes(option)
                          : selected === option;
                        return (
                          <label key={option} className="flex items-center gap-2 text-sm text-gray-600">
                            <input
                              type={question.type === "multiple" ? "checkbox" : "radio"}
                              name={question.id}
                              checked={checked}
                              onChange={() => setAnswers((current) => {
                                if (question.type === "multiple") {
                                  const previous = Array.isArray(current[question.id]) ? current[question.id] as string[] : [];
                                  return {
                                    ...current,
                                    [question.id]: checked
                                      ? previous.filter((answer) => answer !== option)
                                      : [...previous, option],
                                  };
                                }
                                return { ...current, [question.id]: option };
                              })}
                              className="accent-[#E8192C]"
                            />
                            {option}
                          </label>
                        );
                      })}
                    </div>
                  )}
                </fieldset>
              ))}

            <button
              type="button"
              onClick={() => void submitSurvey()}
              disabled={saving}
              className="w-full rounded-xl bg-[#E8192C] px-4 py-2.5 text-sm font-bold text-white hover:bg-[#c8151f] disabled:opacity-60"
            >
              {saving ? "Submitting…" : "Submit"}
            </button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}
