import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { createClient } from "@supabase/supabase-js";
import crypto from "node:crypto";

const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "30kb" }));
app.use("/api/", rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false }));

const PORT = process.env.PORT || 10000;
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase = (supabaseUrl && supabaseKey) ? createClient(supabaseUrl, supabaseKey) : null;
const ANSWER_KEY = [2, 0, 3, 1, 2, 0, 3, 1, 0, 3, 1, 2, 3, 1, 2, 0, 1, 2, 0, 3];

function normalizeName(name) {
  return String(name || "").trim().replace(/\s+/g, " ").toLocaleLowerCase("ar");
}
function validateStudent(name, cls) {
  const clean = String(name || "").trim().replace(/\s+/g, " ");
  const words = clean.split(" ").filter(Boolean);
  if (words.length < 3 || clean.length > 120) return null;
  const group = String(cls || "").trim().slice(0, 30);
  if (!group) return null;
  return { name: clean, cls: group, normalized: normalizeName(clean) };
}
function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}
function grade(score) {
  return score >= 18 ? "ممتاز" : score >= 16 ? "جيد جدًا" : score >= 14 ? "جيد" : score >= 12 ? "مقبول" : "يحتاج إلى مراجعة";
}
async function sendWhatsApp({ name, cls, score }) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const to = (process.env.TEACHER_WHATSAPP_TO || "962779641269").replace(/\D/g, "");
  const template = process.env.WHATSAPP_TEMPLATE_NAME || "exam_result_notification";
  const lang = process.env.WHATSAPP_TEMPLATE_LANGUAGE || "ar";
  const version = process.env.WHATSAPP_API_VERSION || "v27.0";
  if (!token || !phoneId) return { sent: false, reason: "WhatsApp Cloud API credentials are not configured." };

  const payload = {
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name: template,
      language: { code: lang },
      components: [{
        type: "body",
        parameters: [
          { type: "text", text: name },
          { type: "text", text: cls },
          { type: "text", text: String(score) },
          { type: "text", text: String(Math.round(score / 20 * 100)) },
          { type: "text", text: grade(score) }
        ]
      }]
    }
  };
  const response = await fetch(`https://graph.facebook.com/${version}/${phoneId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || `WhatsApp API returned ${response.status}`);
  return { sent: true, messageId: data.messages?.[0]?.id || null };
}

app.get("/api/health", (_req, res) => res.json({ ok: true, databaseConfigured: !!supabase }));
app.post("/api/start", async (req, res) => {
  if (!supabase) return res.status(503).json({ error: "الخادم غير مكتمل الإعداد بعد." });
  const student = validateStudent(req.body?.name, req.body?.cls);
  if (!student) return res.status(400).json({ error: "يرجى إدخال الاسم من ثلاثة مقاطع والشعبة." });

  const token = crypto.randomBytes(32).toString("hex");
  const { error } = await supabase.from("exam_attempts").insert({
    student_name: student.name,
    normalized_name: student.normalized,
    class_name: student.cls,
    token_hash: hashToken(token),
    status: "started"
  });
  if (error) {
    if (error.code === "23505") return res.status(409).json({ error: "اسم الطالب مسجل مسبقًا" });
    console.error("start insert:", error);
    return res.status(500).json({ error: "تعذر تسجيل المحاولة." });
  }
  res.json({ ok: true, token });
});

app.post("/api/finish", async (req, res) => {
  if (!supabase) return res.status(503).json({ error: "الخادم غير مكتمل الإعداد بعد." });
  const token = String(req.body?.token || "");
  const answers = req.body?.answers;
  if (token.length < 32 || !Array.isArray(answers) || answers.length !== 20 ||
      answers.some(a => a !== null && (!Number.isInteger(a) || a < 0 || a > 3))) {
    return res.status(400).json({ error: "بيانات التسليم غير صالحة." });
  }
  const tokenHash = hashToken(token);
  const { data: attempt, error: lookupError } = await supabase
    .from("exam_attempts").select("*").eq("token_hash", tokenHash).maybeSingle();
  if (lookupError || !attempt) return res.status(404).json({ error: "لم يتم العثور على محاولة الاختبار." });

  let score = attempt.score;
  if (attempt.status !== "completed") {
    score = answers.reduce((sum, answer, i) => sum + (answer === ANSWER_KEY[i] ? 1 : 0), 0);
    const { error: updateError } = await supabase.from("exam_attempts").update({
      answers, score, status: "completed", completed_at: new Date().toISOString()
    }).eq("id", attempt.id);
    if (updateError) {
      console.error("finish update:", updateError);
      return res.status(500).json({ error: "تعذر حفظ النتيجة." });
    }
  } else if (attempt.whatsapp_status === "sent") {
    return res.json({ saved: true, whatsappSent: true, score });
  }

  // If the first WhatsApp attempt failed or was not configured, a retry can send it later.
  try {
    const sent = await sendWhatsApp({ name: attempt.student_name, cls: attempt.class_name, score });
    if (sent.sent) {
      await supabase.from("exam_attempts").update({ whatsapp_status: "sent", whatsapp_message_id: sent.messageId }).eq("id", attempt.id);
      return res.json({ saved: true, whatsappSent: true, score });
    }
    await supabase.from("exam_attempts").update({ whatsapp_status: "not_configured" }).eq("id", attempt.id);
    return res.json({ saved: true, whatsappSent: false, score });
  } catch (err) {
    console.error("WhatsApp send:", err);
    await supabase.from("exam_attempts").update({ whatsapp_status: "failed" }).eq("id", attempt.id);
    return res.json({ saved: true, whatsappSent: false, score });
  }
});

app.get("*", (_req, res) => res.sendFile(new URL("./public/index.html", import.meta.url).pathname));
app.listen(PORT, "0.0.0.0", () => console.log(`Exam site listening on ${PORT}`));
