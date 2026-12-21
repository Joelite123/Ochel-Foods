import { useEffect, useState } from "react";
import {
  BarChart3, ClipboardList, Download, Pencil, Plus, Trash2, ToggleLeft,
  ToggleRight, X,
} from "lucide-react";
import { supabase } from "@/lib/supabase";
import { toast } from "sonner";

type Audience = "everyone" | "new" | "returning";
type SurveyTrigger = "on_load" | "after_delay" | "first_add_to_cart" | "after_order";
type QuestionType = "single" | "multiple" | "rating" | "text";

type Survey = {
  id: string;
  title: string;
  intro_text: string | null;
  is_active: boolean;
  starts_at: string | null;
  ends_at: string | null;
  audience: Audience;
  trigger: SurveyTrigger;
  delay_seconds: number;
  reshow_after_days: number | null;
  created_at: string;
};

type SurveyQuestion = {
  id: string;
  survey_id?: string;
  position: number;
  question_text: string;
  type: QuestionType;
  options: string[];
  is_required: boolean;
};

type SurveyResponse = {
  id: string;
  visitor_id: string;
  user_id: string | null;
  answers: Record<string, unknown>;
  created_at: string;
};

type SurveyForm = {
  title: string;
  intro_text: string;
  is_active: boolean;
  starts_at: string;
  ends_at: string;
  audience: Audience;
  trigger: SurveyTrigger;
  delay_seconds: string;
  reshow_after_days: string;
};

const EMPTY_FORM: SurveyForm = {
  title: "",
  intro_text: "",
  is_active: false,
  starts_at: "",
  ends_at: "",
  audience: "everyone",
  trigger: "on_load",
  delay_seconds: "10",
  reshow_after_days: "",
};

const RATING_OPTIONS = ["1", "2", "3", "4", "5"];

function newQuestion(position: number): SurveyQuestion {
  return {
    id: crypto.randomUUID(),
    position,
    question_text: "",
    type: "single",
    options: [""],
    is_required: true,
  };
}

function toLocalDateTime(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function answerText(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join("; ");
  if (value === null || value === undefined) return "";
  return String(value);
}

async function fetchSurveyResponses(surveyId: string): Promise<SurveyResponse[]> {
  const pageSize = 100;
  const responses: SurveyResponse[] = [];

  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from("survey_responses")
      .select("id, visitor_id, user_id, answers, created_at")
      .eq("survey_id", surveyId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, from + pageSize - 1);
    if (error) throw error;

    const page = (data ?? []) as SurveyResponse[];
    responses.push(...page);
    if (page.length < pageSize) return responses;
  }
}

function exportResponsesCSV(survey: Survey, questions: SurveyQuestion[], responses: SurveyResponse[]) {
  const headers = [
    "Response ID",
    "Created At",
    "Visitor ID",
    "User ID",
    ...questions.map((question) => question.question_text),
  ];
  const rows = responses.map((response) => [
    response.id,
    response.created_at,
    response.visitor_id,
    response.user_id ?? "",
    ...questions.map((question) => answerText(response.answers?.[question.id])),
  ]);
  const csv = [headers, ...rows]
    .map((row) => row.map((value) => `"${String(value).replace(/"/g, '""')}"`).join(","))
    .join("\n");
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `survey-${survey.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-")}-responses.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export default function AdminSurveys() {
  const [surveys, setSurveys] = useState<Survey[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Survey | null>(null);
  const [form, setForm] = useState<SurveyForm>(EMPTY_FORM);
  const [questions, setQuestions] = useState<SurveyQuestion[]>([]);
  const [originalQuestionIds, setOriginalQuestionIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [loadingQuestions, setLoadingQuestions] = useState(false);
  const [resultsSurvey, setResultsSurvey] = useState<Survey | null>(null);
  const [resultsQuestions, setResultsQuestions] = useState<SurveyQuestion[]>([]);
  const [responses, setResponses] = useState<SurveyResponse[]>([]);
  const [loadingResults, setLoadingResults] = useState(false);

  const loadSurveys = async () => {
    setLoading(true);
    const { data, error } = await supabase
      .from("surveys")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) toast.error("Could not load surveys");
    else setSurveys((data ?? []) as Survey[]);
    setLoading(false);
  };

  useEffect(() => { void loadSurveys(); }, []);

  const openNew = () => {
    setEditing(null);
    setForm({ ...EMPTY_FORM });
    setQuestions([newQuestion(1)]);
    setOriginalQuestionIds([]);
    setModalOpen(true);
  };

  const openEdit = async (survey: Survey) => {
    setEditing(survey);
    setForm({
      title: survey.title,
      intro_text: survey.intro_text ?? "",
      is_active: survey.is_active,
      starts_at: toLocalDateTime(survey.starts_at),
      ends_at: toLocalDateTime(survey.ends_at),
      audience: survey.audience,
      trigger: survey.trigger,
      delay_seconds: String(survey.delay_seconds),
      reshow_after_days: survey.reshow_after_days === null ? "" : String(survey.reshow_after_days),
    });
    setModalOpen(true);
    setLoadingQuestions(true);
    const { data, error } = await supabase
      .from("survey_questions")
      .select("*")
      .eq("survey_id", survey.id)
      .order("position");
    setLoadingQuestions(false);
    if (error) {
      toast.error("Could not load survey questions");
      setModalOpen(false);
      setEditing(null);
      return;
    }

    const loadedQuestions = ((data ?? []) as SurveyQuestion[]).map((question) => ({
      ...question,
      options: Array.isArray(question.options) ? question.options : [],
    }));
    setQuestions(loadedQuestions.length ? loadedQuestions : [newQuestion(1)]);
    setOriginalQuestionIds(loadedQuestions.map((question) => question.id));
  };

  const closeModal = () => {
    setModalOpen(false);
    setEditing(null);
  };

  const updateQuestion = (index: number, patch: Partial<SurveyQuestion>) => {
    setQuestions((current) => current.map((question, i) => i === index ? { ...question, ...patch } : question));
  };

  const handleQuestionTypeChange = (index: number, type: QuestionType) => {
    const options = type === "rating" ? RATING_OPTIONS : type === "text" ? [] : [""];
    updateQuestion(index, { type, options });
  };

  const addQuestion = () => {
    if (questions.length >= 6) return;
    setQuestions((current) => [...current, newQuestion(current.length + 1)]);
  };

  const removeQuestion = (index: number) => {
    if (questions.length <= 1) return;
    setQuestions((current) => current
      .filter((_, i) => i !== index)
      .map((question, i) => ({ ...question, position: i + 1 })));
  };

  const handleSave = async () => {
    if (!form.title.trim()) {
      toast.error("Survey title is required");
      return;
    }
    if (questions.some((question) => !question.question_text.trim())) {
      toast.error("Every question needs text");
      return;
    }

    const questionPayload = questions.map((question, index) => {
      const options = question.type === "rating"
        ? RATING_OPTIONS
        : question.type === "text"
          ? []
          : question.options.map((option) => option.trim()).filter(Boolean);
      return { ...question, options, position: index + 1 };
    });
    if (questionPayload.some((question) => ["single", "multiple"].includes(question.type) && !question.options.length)) {
      toast.error("Add at least one option to each choice question");
      return;
    }

    setSaving(true);
    const surveyPayload = {
      title: form.title.trim(),
      intro_text: form.intro_text.trim() || null,
      is_active: form.is_active,
      starts_at: form.starts_at ? new Date(form.starts_at).toISOString() : null,
      ends_at: form.ends_at ? new Date(form.ends_at).toISOString() : null,
      audience: form.audience,
      trigger: form.trigger,
      delay_seconds: Math.max(0, Number(form.delay_seconds) || 0),
      reshow_after_days: form.reshow_after_days === "" ? null : Math.max(0, Number(form.reshow_after_days) || 0),
    };

    let surveyId = editing?.id;
    let surveyError;
    if (editing) {
      ({ error: surveyError } = await supabase.from("surveys").update(surveyPayload).eq("id", editing.id));
    } else {
      const { data, error } = await supabase.from("surveys").insert(surveyPayload).select("id").single();
      surveyError = error;
      surveyId = data?.id;
    }
    if (surveyError || !surveyId) {
      setSaving(false);
      toast.error(surveyError?.message ?? "Could not save survey");
      return;
    }

    const questionRows = questionPayload.map((question) => ({
      id: question.id,
      survey_id: surveyId,
      position: question.position,
      question_text: question.question_text.trim(),
      type: question.type,
      options: question.options,
      is_required: question.is_required,
    }));
    const { error: questionsError } = await supabase.from("survey_questions").upsert(questionRows);
    if (questionsError) {
      setSaving(false);
      toast.error("Survey saved, but questions could not be saved");
      return;
    }

    const removedQuestionIds = originalQuestionIds.filter(
      (id) => !questionPayload.some((question) => question.id === id)
    );
    if (removedQuestionIds.length) {
      const { error } = await supabase.from("survey_questions").delete().in("id", removedQuestionIds);
      if (error) {
        setSaving(false);
        toast.error("Survey saved, but removed questions could not be deleted");
        return;
      }
    }

    setSaving(false);
    toast.success(editing ? "Survey updated" : "Survey created");
    closeModal();
    void loadSurveys();
  };

  const toggleActive = async (survey: Survey) => {
    const { error } = await supabase
      .from("surveys")
      .update({ is_active: !survey.is_active })
      .eq("id", survey.id);
    if (error) {
      toast.error(error.message);
      return;
    }
    setSurveys((current) => current.map((item) =>
      item.id === survey.id ? { ...item, is_active: !item.is_active } : item
    ));
  };

  const deleteSurvey = async (survey: Survey) => {
    if (!window.confirm(`Delete "${survey.title}"? This cannot be undone.`)) return;
    const { error } = await supabase.from("surveys").delete().eq("id", survey.id);
    if (error) {
      toast.error(error.message);
      return;
    }
    setSurveys((current) => current.filter((item) => item.id !== survey.id));
    toast.success("Survey deleted");
  };

  const viewResults = async (survey: Survey) => {
    setResultsSurvey(survey);
    setResultsQuestions([]);
    setResponses([]);
    setLoadingResults(true);
    try {
      const [questionsResult, responsesResult] = await Promise.all([
        supabase
          .from("survey_questions")
          .select("*")
          .eq("survey_id", survey.id)
          .order("position"),
        fetchSurveyResponses(survey.id),
      ]);
      if (questionsResult.error) throw questionsResult.error;
      setResultsQuestions(((questionsResult.data ?? []) as SurveyQuestion[]).map((question) => ({
        ...question,
        options: Array.isArray(question.options) ? question.options : [],
      })));
      setResponses(responsesResult);
    } catch (error: unknown) {
      console.error("[AdminSurveys] Could not load survey results:", error);
      toast.error("Could not load survey results");
      setResultsSurvey(null);
    } finally {
      setLoadingResults(false);
    }
  };

  const closeResults = () => setResultsSurvey(null);

  const fieldClass = "w-full border-2 border-gray-200 focus:border-[#E8192C] rounded-xl px-3 py-2 text-sm font-[Montserrat] focus:outline-none";

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-chewy text-xl text-gray-800">Surveys</h2>
          <p className="text-gray-400 text-sm font-[Montserrat]">Create surveys and review responses.</p>
        </div>
        <button onClick={openNew}
          className="flex items-center gap-2 bg-[#E8192C] text-white px-4 py-2 rounded-xl font-bold font-[Montserrat] text-sm hover:bg-[#c8151f]">
          <Plus className="w-4 h-4" /> New Survey
        </button>
      </div>

      <div className="space-y-4">
        {loading ? (
          <div className="text-center py-12 text-gray-400 font-[Montserrat]">Loading…</div>
        ) : surveys.length === 0 ? (
          <div className="bg-white rounded-2xl border border-gray-100 p-8 text-center text-gray-400 font-[Montserrat]">
            No surveys yet. Create your first one!
          </div>
        ) : surveys.map((survey) => (
          <div key={survey.id} className={`bg-white rounded-2xl border overflow-hidden ${survey.is_active ? "border-green-200" : "border-gray-100"}`}>
            <div className="p-4 flex items-start gap-3">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="font-chewy text-lg text-gray-800">{survey.title}</p>
                  {survey.is_active && <span className="text-xs bg-green-100 text-green-700 px-2 py-0.5 rounded-full font-[Montserrat] font-bold">LIVE</span>}
                  {!survey.is_active && <span className="text-xs bg-gray-100 text-gray-400 px-2 py-0.5 rounded-full font-[Montserrat]">Paused</span>}
                </div>
                <p className="text-xs text-gray-500 font-[Montserrat] mt-1">
                  {survey.audience} · {survey.trigger.replace(/_/g, " ")}
                  {survey.trigger === "after_delay" ? ` · ${survey.delay_seconds}s delay` : ""}
                  {survey.reshow_after_days !== null ? ` · reshow after ${survey.reshow_after_days} days` : ""}
                </p>
                {(survey.starts_at || survey.ends_at) && (
                  <p className="text-xs text-gray-400 font-[Montserrat] mt-0.5">
                    {survey.starts_at && `From ${new Date(survey.starts_at).toLocaleDateString("en-GB")}`}
                    {survey.ends_at && ` · Until ${new Date(survey.ends_at).toLocaleDateString("en-GB")}`}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2 flex-shrink-0">
                <button onClick={() => void viewResults(survey)} title="View results"
                  className="text-gray-400 hover:text-blue-600 p-1.5 rounded-lg hover:bg-blue-50">
                  <BarChart3 className="w-4 h-4" />
                </button>
                <button onClick={() => void toggleActive(survey)} title={survey.is_active ? "Pause" : "Activate"}
                  className={`p-1.5 rounded-lg transition-colors ${survey.is_active ? "text-green-600 hover:bg-green-50" : "text-gray-400 hover:bg-gray-100"}`}>
                  {survey.is_active ? <ToggleRight className="w-5 h-5" /> : <ToggleLeft className="w-5 h-5" />}
                </button>
                <button onClick={() => void openEdit(survey)} title="Edit survey"
                  className="text-gray-400 hover:text-[#E8192C] p-1.5 rounded-lg hover:bg-red-50">
                  <Pencil className="w-4 h-4" />
                </button>
                <button onClick={() => void deleteSurvey(survey)} title="Delete survey"
                  className="text-gray-300 hover:text-red-500 p-1.5 rounded-lg">
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>

      {modalOpen && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-start justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl my-4">
            <div className="flex items-center justify-between p-5 border-b">
              <h2 className="font-chewy text-xl text-gray-800">{editing ? "Edit Survey" : "New Survey"}</h2>
              <button onClick={closeModal}><X className="w-5 h-5 text-gray-400" /></button>
            </div>
            <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
              <div>
                <label className="text-sm font-semibold font-[Montserrat] text-gray-700 block mb-1">Title *</label>
                <input value={form.title} onChange={(e) => setForm((current) => ({ ...current, title: e.target.value }))}
                  className={fieldClass} />
              </div>
              <div>
                <label className="text-sm font-semibold font-[Montserrat] text-gray-700 block mb-1">Intro text</label>
                <textarea value={form.intro_text} onChange={(e) => setForm((current) => ({ ...current, intro_text: e.target.value }))}
                  className={`${fieldClass} resize-none`} rows={2} />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-sm font-semibold font-[Montserrat] text-gray-700 block mb-1">Audience</label>
                  <select value={form.audience} onChange={(e) => setForm((current) => ({ ...current, audience: e.target.value as Audience }))}
                    className={fieldClass}>
                    <option value="everyone">Everyone</option>
                    <option value="new">New customers</option>
                    <option value="returning">Returning customers</option>
                  </select>
                </div>
                <div>
                  <label className="text-sm font-semibold font-[Montserrat] text-gray-700 block mb-1">Trigger</label>
                  <select value={form.trigger} onChange={(e) => setForm((current) => ({ ...current, trigger: e.target.value as SurveyTrigger }))}
                    className={fieldClass}>
                    <option value="on_load">On page load</option>
                    <option value="after_delay">After a delay</option>
                    <option value="first_add_to_cart">First add to cart</option>
                    <option value="after_order">After order</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                {form.trigger === "after_delay" && (
                  <div>
                    <label className="text-sm font-semibold font-[Montserrat] text-gray-700 block mb-1">Delay (seconds)</label>
                    <input type="number" min="0" value={form.delay_seconds}
                      onChange={(e) => setForm((current) => ({ ...current, delay_seconds: e.target.value }))}
                      className={fieldClass} />
                  </div>
                )}
                <div>
                  <label className="text-sm font-semibold font-[Montserrat] text-gray-700 block mb-1">Reshow after (days)</label>
                  <input type="number" min="0" value={form.reshow_after_days}
                    onChange={(e) => setForm((current) => ({ ...current, reshow_after_days: e.target.value }))}
                    className={fieldClass} placeholder="Never" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-sm font-semibold font-[Montserrat] text-gray-700 block mb-1">Start Date</label>
                  <input type="datetime-local" value={form.starts_at}
                    onChange={(e) => setForm((current) => ({ ...current, starts_at: e.target.value }))}
                    className={fieldClass} />
                </div>
                <div>
                  <label className="text-sm font-semibold font-[Montserrat] text-gray-700 block mb-1">End Date</label>
                  <input type="datetime-local" value={form.ends_at}
                    onChange={(e) => setForm((current) => ({ ...current, ends_at: e.target.value }))}
                    className={fieldClass} />
                </div>
              </div>

              <div className="border-t pt-4 space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-sm font-semibold font-[Montserrat] text-gray-700">Questions ({questions.length}/6)</p>
                  <button type="button" onClick={addQuestion} disabled={questions.length >= 6}
                    className="flex items-center gap-1 text-xs font-semibold font-[Montserrat] text-[#E8192C] disabled:opacity-40">
                    <Plus className="w-3.5 h-3.5" /> Add question
                  </button>
                </div>
                {loadingQuestions ? (
                  <p className="text-sm text-gray-400 font-[Montserrat] text-center py-4">Loading questions…</p>
                ) : questions.map((question, index) => (
                  <div key={question.id} className="border border-gray-100 rounded-xl p-3 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <p className="text-xs text-gray-400 font-[Montserrat] font-semibold">Question {index + 1}</p>
                      <button type="button" onClick={() => removeQuestion(index)} disabled={questions.length <= 1}
                        className="text-gray-300 hover:text-red-500 disabled:opacity-30">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                    <input value={question.question_text}
                      onChange={(e) => updateQuestion(index, { question_text: e.target.value })}
                      className={fieldClass} placeholder="Question text" />
                    <div className="grid grid-cols-2 gap-3">
                      <select value={question.type}
                        onChange={(e) => handleQuestionTypeChange(index, e.target.value as QuestionType)}
                        className={fieldClass}>
                        <option value="single">Single choice</option>
                        <option value="multiple">Multiple choice</option>
                        <option value="rating">Rating (1–5)</option>
                        <option value="text">Text answer</option>
                      </select>
                      <label className="flex items-center gap-2 text-sm font-[Montserrat] text-gray-600">
                        <input type="checkbox" checked={question.is_required}
                          onChange={(e) => updateQuestion(index, { is_required: e.target.checked })} />
                        Required
                      </label>
                    </div>
                    {(question.type === "single" || question.type === "multiple") && (
                      <div>
                        <label className="text-xs font-semibold font-[Montserrat] text-gray-500 block mb-1">Options (one per line)</label>
                        <textarea value={question.options.join("\n")}
                          onChange={(e) => updateQuestion(index, { options: e.target.value.split("\n") })}
                          className={`${fieldClass} resize-none`} rows={3} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
            <div className="p-5 border-t flex gap-3">
              <button onClick={closeModal} className="flex-1 border border-gray-200 text-gray-600 py-2.5 rounded-xl font-[Montserrat] font-semibold text-sm">Cancel</button>
              <button onClick={() => void handleSave()} disabled={saving || loadingQuestions}
                className="flex-1 bg-[#E8192C] text-white py-2.5 rounded-xl font-[Montserrat] font-bold text-sm hover:bg-[#c8151f] disabled:opacity-60">
                {saving ? "Saving…" : editing ? "Save Changes" : "Create Survey"}
              </button>
            </div>
          </div>
        </div>
      )}

      {resultsSurvey && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-start justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl my-4">
            <div className="flex items-center justify-between p-5 border-b">
              <div>
                <h2 className="font-chewy text-xl text-gray-800">{resultsSurvey.title} — Results</h2>
                <p className="text-xs text-gray-400 font-[Montserrat] mt-1">{responses.length} response{responses.length !== 1 ? "s" : ""}</p>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={() => exportResponsesCSV(resultsSurvey, resultsQuestions, responses)}
                  disabled={loadingResults}
                  className="flex items-center gap-1.5 border border-gray-200 text-gray-600 px-3 py-2 rounded-lg text-xs font-semibold font-[Montserrat] disabled:opacity-40">
                  <Download className="w-3.5 h-3.5" /> Export CSV
                </button>
                <button onClick={closeResults}><X className="w-5 h-5 text-gray-400" /></button>
              </div>
            </div>
            <div className="p-5 space-y-5 max-h-[75vh] overflow-y-auto">
              {loadingResults ? (
                <p className="text-center py-10 text-gray-400 font-[Montserrat]">Loading results…</p>
              ) : resultsQuestions.map((question) => {
                if (question.type === "text") {
                  const textAnswers = responses
                    .map((response) => ({ text: answerText(response.answers?.[question.id]), date: response.created_at }))
                    .filter((answer) => answer.text.trim());
                  return (
                    <div key={question.id} className="border border-gray-100 rounded-xl p-4">
                      <h3 className="font-semibold font-[Montserrat] text-gray-800 mb-3">{question.question_text}</h3>
                      {textAnswers.length ? (
                        <ul className="space-y-2">
                          {textAnswers.map((answer, index) => (
                            <li key={`${answer.date}-${index}`} className="text-sm text-gray-600 font-[Montserrat] border-b border-gray-50 pb-2 last:border-0">
                              <span>{answer.text}</span>
                              <span className="block text-xs text-gray-400 mt-1">{new Date(answer.date).toLocaleString("en-GB")}</span>
                            </li>
                          ))}
                        </ul>
                      ) : <p className="text-sm text-gray-400 font-[Montserrat]">No text answers yet.</p>}
                    </div>
                  );
                }

                const options = question.type === "rating" ? RATING_OPTIONS : question.options;
                return (
                  <div key={question.id} className="border border-gray-100 rounded-xl p-4">
                    <h3 className="font-semibold font-[Montserrat] text-gray-800 mb-3">{question.question_text}</h3>
                    {options.map((option) => {
                      const count = responses.filter((response) => {
                        const answer = response.answers?.[question.id];
                        return Array.isArray(answer)
                          ? answer.map(String).includes(option)
                          : String(answer ?? "") === option;
                      }).length;
                      const percentage = responses.length ? Math.round((count / responses.length) * 100) : 0;
                      return (
                        <div key={option} className="flex items-center justify-between gap-3 text-sm font-[Montserrat] py-1">
                          <span className="text-gray-600">{option}</span>
                          <span className="text-gray-400">{count} ({percentage}%)</span>
                        </div>
                      );
                    })}
                    {!options.length && <p className="text-sm text-gray-400 font-[Montserrat]">No options configured.</p>}
                  </div>
                );
              })}
              {!loadingResults && resultsQuestions.length === 0 && (
                <p className="text-center py-8 text-gray-400 font-[Montserrat]">No questions found.</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
