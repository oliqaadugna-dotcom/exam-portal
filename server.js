require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const { Pool } = require('pg');
const XLSX = require('xlsx');

const app = express();
const PORT = Number(process.env.PORT || 3000);

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'ChangeMe123!';
const DEFAULT_ACADEMIC_YEAR = String(process.env.ACADEMIC_YEAR || '2026/27').trim();

const VALID_EXAM_TYPES = new Set(['test', 'mid', 'final']);

// In-memory Exam Auth sessions (valid for 2 hours)
const authSessions = new Map();

// Connected Admin dashboards for live updates (SSE)
const adminClients = new Set();

function broadcastAdminEvent(payload) {
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of adminClients) {
    try {
      res.write(msg);
    } catch (_) {
      adminClients.delete(res);
    }
  }
}

function createExamToken(examType) {
  const token = crypto.randomBytes(24).toString('hex');
  const exp = Date.now() + 2 * 60 * 60 * 1000;
  authSessions.set(token, { examType, exp });
  return token;
}

function verifyExamToken(req, examType) {
  const hdr = String(req.headers['x-exam-token'] || '').trim();
  if (!hdr) return false;
  const rec = authSessions.get(hdr);
  if (!rec) return false;
  if (Date.now() > rec.exp) {
    authSessions.delete(hdr);
    return false;
  }
  return rec.examType === examType;
}

function generateStudentPassword() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('localhost')
    ? false
    : { rejectUnauthorized: false }
});

app.use(express.json({ limit: '15mb' }));

function requireAdmin(req, res, next) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Exam Admin"');
    return res.status(401).send('Authentication required');
  }
  const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  const user = idx >= 0 ? decoded.slice(0, idx).trim() : '';
  const pass = idx >= 0 ? decoded.slice(idx + 1).trim() : '';
  if (user === ADMIN_USER.trim() && pass === ADMIN_PASS.trim()) return next();
  res.setHeader('WWW-Authenticate', 'Basic realm="Exam Admin"');
  return res.status(401).send('Invalid username or password');
}

app.use('/admin.html', requireAdmin);
app.use('/api/admin', requireAdmin);
app.use(express.static('public'));

// SSE endpoint for real-time Admin Dashboard updates
app.get('/api/admin/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  adminClients.add(res);
  res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);

  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (_) {
      clearInterval(keepAlive);
      adminClients.delete(res);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    adminClients.delete(res);
  });
});

function normalizeGrade(val) {
  const s = String(val ?? '').trim();
  const m = s.match(/(\d+)/);
  return m ? m[1] : s.toLowerCase();
}

function normalizeSection(val) {
  return String(val ?? '').trim().toUpperCase();
}

function normalizeAcademicYear(val) {
  const s = String(val ?? '').trim();
  return s || DEFAULT_ACADEMIC_YEAR;
}

function computeRemainingSeconds(att) {
  const totalSec = (Number(att.duration_minutes) || 12) * 60;
  if (
    att.status === 'Locked' &&
    att.remaining_seconds !== null &&
    att.remaining_seconds !== undefined
  ) {
    return Math.max(0, Number(att.remaining_seconds));
  }
  const pausedSec = Number(att.paused_seconds) || 0;
  const activeLockSec = att.locked_at
    ? Math.max(0, Math.floor((Date.now() - new Date(att.locked_at).getTime()) / 1000))
    : 0;
  const rawElapsedSec = Math.floor((Date.now() - new Date(att.started_at).getTime()) / 1000);
  const effectiveElapsedSec = Math.max(0, rawElapsedSec - pausedSec - activeLockSec);
  return Math.max(0, totalSec - effectiveElapsedSec);
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS students (
      id SERIAL PRIMARY KEY,
      student_no TEXT NOT NULL,
      student_name TEXT NOT NULL,
      sex TEXT DEFAULT '',
      grade TEXT NOT NULL,
      section TEXT NOT NULL,
      academic_year TEXT NOT NULL DEFAULT '${DEFAULT_ACADEMIC_YEAR}',
      student_password TEXT NOT NULL DEFAULT '',
      UNIQUE (student_no, grade, section, academic_year)
    );
  `);

  await pool.query(`
    ALTER TABLE students
    ADD COLUMN IF NOT EXISTS academic_year TEXT NOT NULL DEFAULT '${DEFAULT_ACADEMIC_YEAR}',
    ADD COLUMN IF NOT EXISTS student_password TEXT NOT NULL DEFAULT '';
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS exam_settings (
      exam_type TEXT PRIMARY KEY,
      is_exam_active INTEGER NOT NULL DEFAULT 0,
      question_count INTEGER NOT NULL DEFAULT 10,
      points_per_question REAL NOT NULL DEFAULT 1,
      duration_minutes INTEGER NOT NULL DEFAULT 12,
      exam_pin TEXT NOT NULL DEFAULT '1234'
    );
  `);

  await pool.query(`
    ALTER TABLE exam_settings
    ADD COLUMN IF NOT EXISTS exam_pin TEXT NOT NULL DEFAULT '1234';
  `);

  for (const t of ['test', 'mid', 'final']) {
    await pool.query(
      `INSERT INTO exam_settings (exam_type, is_exam_active, question_count, points_per_question, duration_minutes, exam_pin)
       VALUES ($1, 0, 10, 1, 12, '1234')
       ON CONFLICT (exam_type) DO NOTHING`,
      [t]
    );
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS questions (
      id SERIAL PRIMARY KEY,
      exam_type TEXT NOT NULL,
      grade TEXT NOT NULL DEFAULT 'all',
      question_text TEXT NOT NULL,
      option_a TEXT NOT NULL,
      option_b TEXT NOT NULL,
      option_c TEXT NOT NULL,
      option_d TEXT NOT NULL,
      correct_answer TEXT NOT NULL
    );
  `);

  await pool.query(`
    ALTER TABLE questions
    ADD COLUMN IF NOT EXISTS grade TEXT NOT NULL DEFAULT 'all';
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS results (
      id SERIAL PRIMARY KEY,
      student_no TEXT NOT NULL,
      student_name TEXT NOT NULL,
      grade TEXT NOT NULL,
      section TEXT NOT NULL,
      academic_year TEXT NOT NULL DEFAULT '${DEFAULT_ACADEMIC_YEAR}',
      exam_type TEXT NOT NULL,
      score REAL NOT NULL DEFAULT 0,
      total_questions INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'Submitted',
      submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (student_no, grade, section, exam_type, academic_year)
    );
  `);

  await pool.query(`
    ALTER TABLE results
    ADD COLUMN IF NOT EXISTS total_questions INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS academic_year TEXT NOT NULL DEFAULT '${DEFAULT_ACADEMIC_YEAR}';
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS exam_attempts (
      id SERIAL PRIMARY KEY,
      student_no TEXT NOT NULL,
      grade TEXT NOT NULL,
      section TEXT NOT NULL,
      academic_year TEXT NOT NULL DEFAULT '${DEFAULT_ACADEMIC_YEAR}',
      exam_type TEXT NOT NULL,
      question_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      answers JSONB NOT NULL DEFAULT '{}'::jsonb,
      current_index INTEGER NOT NULL DEFAULT 0,
      started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      locked_at TIMESTAMP NULL,
      paused_seconds INTEGER NOT NULL DEFAULT 0,
      remaining_seconds INTEGER NULL,
      duration_minutes INTEGER NOT NULL DEFAULT 12,
      status TEXT NOT NULL DEFAULT 'in_progress',
      lock_reason TEXT DEFAULT '',
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (student_no, grade, section, exam_type, academic_year)
    );
  `);

  await pool.query(`
    ALTER TABLE exam_attempts
    ADD COLUMN IF NOT EXISTS locked_at TIMESTAMP NULL,
    ADD COLUMN IF NOT EXISTS paused_seconds INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS remaining_seconds INTEGER NULL,
    ADD COLUMN IF NOT EXISTS academic_year TEXT NOT NULL DEFAULT '${DEFAULT_ACADEMIC_YEAR}';
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_questions_exam_grade ON questions (exam_type, grade);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_results_lookup ON results (academic_year, grade, section, exam_type);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_attempts_lookup ON exam_attempts (academic_year, grade, section, exam_type, status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_students_lookup ON students (academic_year, grade, section);`);
}

// ==========================================
// Student Endpoints
// ==========================================

app.get('/api/classes', async (req, res) => {
  try {
    const academicYear = normalizeAcademicYear(req.query.academic_year);
    const r = await pool.query(
      `SELECT DISTINCT grade, section, academic_year
       FROM students
       WHERE academic_year = $1
       ORDER BY grade, section`,
      [academicYear]
    );
    return res.json({ academic_year: academicYear, classes: r.rows });
  } catch (err) {
    console.error('public classes error:', err);
    return res.status(500).json({ error: 'Failed to load classes.' });
  }
});

app.post('/api/auth/verify', async (req, res) => {
  try {
    const examType = String(req.body.exam_type || 'test').toLowerCase();
    const pin = String(req.body.pin || '').trim();

    if (!VALID_EXAM_TYPES.has(examType) || !pin) {
      return res.status(400).json({ error: 'Exam type and PIN are required.' });
    }

    const r = await pool.query(
      `SELECT is_exam_active, exam_pin FROM exam_settings WHERE exam_type = $1`,
      [examType]
    );
    const row = r.rows[0];
    if (!row || Number(row.is_exam_active) !== 1) {
      return res.status(403).json({ error: `${examType.toUpperCase()} exam is currently inactive.` });
    }
    if (String(row.exam_pin || '').trim() !== pin) {
      return res.status(401).json({ error: 'Invalid Exam PIN.' });
    }

    const token = createExamToken(examType);
    return res.json({ ok: true, exam_type: examType, token });
  } catch (err) {
    console.error('auth/verify error:', err);
    return res.status(500).json({ error: 'Failed to verify PIN.' });
  }
});

app.post('/api/exam/start', async (req, res) => {
  try {
    const studentNo = String(req.body.student_no ?? req.body.no ?? '').trim();
    const password = String(req.body.password ?? req.body.student_password ?? '').trim();
    const grade = normalizeGrade(req.body.grade);
    const section = normalizeSection(req.body.section);
    const academicYear = normalizeAcademicYear(req.body.academic_year);
    const examType = String(req.body.exam_type || 'test').toLowerCase();

    if (!studentNo || !password || !grade || !section) {
      return res.status(400).json({ error: 'Password, Student NO, Grade, and Section are required.' });
    }
    if (!VALID_EXAM_TYPES.has(examType)) {
      return res.status(400).json({ error: 'Invalid exam type.' });
    }
    if (!verifyExamToken(req, examType)) {
      return res.status(401).json({ error: 'Please complete Exam PIN authentication first.' });
    }

    const stRes = await pool.query(
      `SELECT student_no, student_name, sex, grade, section, academic_year, student_password
       FROM students
       WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4`,
      [studentNo, grade, section, academicYear]
    );
    if (!stRes.rows.length) {
      return res.status(404).json({ error: 'Student not found in marklist for this Grade, Section, and Academic Year.' });
    }
    const student = stRes.rows[0];
    if (String(student.student_password || '').trim() !== password) {
      return res.status(401).json({ error: 'Invalid student password.' });
    }

    const studentGrade = normalizeGrade(student.grade);
    const studentSection = normalizeSection(student.section);

    const settingsRes = await pool.query(`SELECT * FROM exam_settings WHERE exam_type = $1`, [examType]);
    const settings = settingsRes.rows[0];
    if (!settings || Number(settings.is_exam_active) !== 1) {
      return res.status(403).json({ error: `${examType.toUpperCase()} exam is currently inactive.` });
    }

    const existingRes = await pool.query(
      `SELECT id, status, score FROM results
       WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND exam_type = $4 AND academic_year = $5`,
      [student.student_no, studentGrade, studentSection, examType, academicYear]
    );
    if (existingRes.rows.length) {
      return res.status(409).json({
        error: `You have already completed ${examType.toUpperCase()} (${existingRes.rows[0].status}).`
      });
    }

    const attemptRes = await pool.query(
      `SELECT * FROM exam_attempts
       WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND exam_type = $4 AND academic_year = $5
         AND status IN ('in_progress', 'Locked')`,
      [student.student_no, studentGrade, studentSection, examType, academicYear]
    );

    if (attemptRes.rows.length) {
      const att = attemptRes.rows[0];

      if (att.status === 'Locked') {
        return res.status(423).json({
          locked: true,
          error: 'Your exam is currently LOCKED. Your timer and answers are saved; ask your teacher to unlock it.'
        });
      }

      const qIds = Array.isArray(att.question_ids) ? att.question_ids : [];
      const remainingSeconds = computeRemainingSeconds(att);

      let orderedQuestions = [];
      if (qIds.length) {
        const qRes = await pool.query(
          `SELECT id, question_text, option_a, option_b, option_c, option_d
           FROM questions WHERE id = ANY($1::int[])`,
          [qIds]
        );
        const qMap = new Map(qRes.rows.map(r => [Number(r.id), r]));
        orderedQuestions = qIds.map(id => qMap.get(Number(id))).filter(Boolean);
      }

      if (orderedQuestions.length) {
        return res.json({
          resumed: true,
          academic_year: academicYear,
          student: {
            student_no: student.student_no,
            student_name: student.student_name,
            grade: studentGrade,
            section: studentSection
          },
          exam_type: examType,
          duration_minutes: Number(att.duration_minutes) || 12,
          remaining_seconds: remainingSeconds,
          points_per_question: Number(settings.points_per_question) || 1,
          saved_answers: att.answers || {},
          current_index: Number(att.current_index) || 0,
          questions: orderedQuestions
        });
      }
    }

    const limitCount = Math.max(1, Number(settings.question_count) || 10);
    const durationMins = Number(settings.duration_minutes) || 12;

    const qRes = await pool.query(
      `SELECT id, question_text, option_a, option_b, option_c, option_d
       FROM questions
       WHERE exam_type = $1 AND (grade = $2 OR LOWER(grade) = 'all')
       ORDER BY RANDOM()
       LIMIT $3`,
      [examType, studentGrade, limitCount]
    );

    if (!qRes.rows.length) {
      return res.status(404).json({
        error: `No ${examType.toUpperCase()} questions uploaded for Grade ${studentGrade}.`
      });
    }

    const qIds = qRes.rows.map(q => q.id);
    await pool.query(
      `INSERT INTO exam_attempts (student_no, grade, section, academic_year, exam_type, question_ids, answers, current_index, started_at, locked_at, paused_seconds, remaining_seconds, duration_minutes, status, lock_reason, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, '{}'::jsonb, 0, CURRENT_TIMESTAMP, NULL, 0, $7, $8, 'in_progress', '', CURRENT_TIMESTAMP)
       ON CONFLICT (student_no, grade, section, exam_type, academic_year) DO UPDATE SET
         question_ids = EXCLUDED.question_ids,
         answers = '{}'::jsonb,
         current_index = 0,
         started_at = CURRENT_TIMESTAMP,
         locked_at = NULL,
         paused_seconds = 0,
         remaining_seconds = EXCLUDED.remaining_seconds,
         duration_minutes = EXCLUDED.duration_minutes,
         status = 'in_progress',
         lock_reason = '',
         updated_at = CURRENT_TIMESTAMP`,
      [student.student_no, studentGrade, studentSection, academicYear, examType, JSON.stringify(qIds), durationMins * 60, durationMins]
    );

    return res.json({
      resumed: false,
      academic_year: academicYear,
      student: {
        student_no: student.student_no,
        student_name: student.student_name,
        grade: studentGrade,
        section: studentSection
      },
      exam_type: examType,
      duration_minutes: durationMins,
      remaining_seconds: durationMins * 60,
      points_per_question: Number(settings.points_per_question) || 1,
      saved_answers: {},
      current_index: 0,
      questions: qRes.rows
    });
  } catch (err) {
    console.error('exam/start error:', err);
    return res.status(500).json({ error: 'Failed to start exam.' });
  }
});

app.post('/api/exam/autosave', async (req, res) => {
  try {
    const studentNo = String(req.body.student_no ?? req.body.no ?? '').trim();
    const grade = normalizeGrade(req.body.grade);
    const section = normalizeSection(req.body.section);
    const academicYear = normalizeAcademicYear(req.body.academic_year);
    const examType = String(req.body.exam_type || 'test').toLowerCase();
    const answers = req.body.answers && typeof req.body.answers === 'object' ? req.body.answers : {};
    const currentIndex = Math.max(0, Number(req.body.current_index) || 0);
    const trigger = String(req.body.trigger || 'interruption');
    const lockReason = String(req.body.lock_reason || '').trim();
    const remSec = Number.isFinite(Number(req.body.remaining_seconds))
      ? Math.max(0, Math.floor(Number(req.body.remaining_seconds)))
      : null;

    if (!studentNo || !grade || !section || !VALID_EXAM_TYPES.has(examType)) {
      return res.status(400).json({ error: 'Invalid autosave payload.' });
    }
    if (!verifyExamToken(req, examType)) {
      return res.status(401).json({ error: 'Unauthorized autosave.' });
    }

    const isLock = trigger === 'locked';

    await pool.query(
      `UPDATE exam_attempts
       SET answers = $6::jsonb,
           current_index = $7,
           remaining_seconds = COALESCE($10, remaining_seconds),
           status = CASE WHEN $8 THEN 'Locked' ELSE status END,
           lock_reason = CASE WHEN $8 THEN $9 ELSE lock_reason END,
           locked_at = CASE
             WHEN $8 AND locked_at IS NULL THEN CURRENT_TIMESTAMP
             ELSE locked_at
           END,
           updated_at = CURRENT_TIMESTAMP
       WHERE student_no = $1
         AND grade = $2
         AND UPPER(section) = $3
         AND academic_year = $4
         AND exam_type = $5
         AND (status = 'in_progress' OR $8)`,
      [studentNo, grade, section, academicYear, examType, JSON.stringify(answers), currentIndex, isLock, lockReason, remSec]
    );

    if (isLock) {
      broadcastAdminEvent({
        type: 'exam_locked',
        student_no: studentNo,
        grade,
        section,
        academic_year: academicYear,
        exam_type: examType,
        status: 'Locked',
        lock_reason: lockReason
      });
    }

    return res.json({ ok: true, status: isLock ? 'Locked' : 'in_progress' });
  } catch (err) {
    console.error('exam/autosave error:', err);
    return res.status(500).json({ error: 'Failed to autosave.' });
  }
});

app.post('/api/exam/submit', async (req, res) => {
  try {
    const studentNo = String(req.body.student_no ?? req.body.no ?? '').trim();
    const grade = normalizeGrade(req.body.grade);
    const section = normalizeSection(req.body.section);
    const academicYear = normalizeAcademicYear(req.body.academic_year);
    const examType = String(req.body.exam_type || 'test').toLowerCase();
    const requestedStatus = String(req.body.status || 'Submitted');
    const lockReason = String(req.body.lock_reason || '').trim();
    const answers = req.body.answers && typeof req.body.answers === 'object' ? req.body.answers : {};

    if (!studentNo || !grade || !section || !VALID_EXAM_TYPES.has(examType)) {
      return res.status(400).json({ error: 'Invalid submission payload.' });
    }
    if (!verifyExamToken(req, examType)) {
      return res.status(401).json({ error: 'Unauthorized submission. Please authenticate with Exam PIN.' });
    }

    // Rule: Locked exams must NEVER be submitted as results/Auto-Submitted
    if (requestedStatus === 'Locked') {
      return res.status(400).json({ error: 'Locked exams cannot be submitted. Use autosave lock instead.' });
    }

    const stRes = await pool.query(
      `SELECT student_no, student_name, grade, section, academic_year
       FROM students
       WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4`,
      [studentNo, grade, section, academicYear]
    );
    if (!stRes.rows.length) {
      return res.status(404).json({ error: 'Student record not found.' });
    }
    const student = stRes.rows[0];
    const studentGrade = normalizeGrade(student.grade);
    const studentSection = normalizeSection(student.section);

    const attRes = await pool.query(
      `SELECT * FROM exam_attempts
       WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4 AND exam_type = $5`,
      [student.student_no, studentGrade, studentSection, academicYear, examType]
    );
    const att = attRes.rows[0];
    if (att && att.status === 'Locked') {
      return res.status(423).json({
        error: 'Exam is currently LOCKED. Unlock is required before submission.'
      });
    }

    let status = requestedStatus === 'Auto-Submitted' ? 'Auto-Submitted' : 'Submitted';
    if (status === 'Auto-Submitted' && att) {
      const remSec = computeRemainingSeconds(att);
      if (remSec > 0) {
        status = 'Submitted';
      }
    }

    const existingRes = await pool.query(
      `SELECT score, total_questions, status FROM results
       WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND exam_type = $4 AND academic_year = $5`,
      [student.student_no, studentGrade, studentSection, examType, academicYear]
    );
    if (existingRes.rows.length) {
      return res.status(409).json({ error: 'Duplicate submission is not allowed.' });
    }

    const settingsRes = await pool.query(
      `SELECT is_exam_active, points_per_question FROM exam_settings WHERE exam_type = $1`,
      [examType]
    );
    const settings = settingsRes.rows[0];
    if (!settings || Number(settings.is_exam_active) !== 1) {
      return res.status(403).json({ error: `${examType.toUpperCase()} exam is currently inactive.` });
    }
    const pointsPerQ = Number(settings.points_per_question) || 1;

    const questionIds = Object.keys(answers)
      .map(k => Number(k))
      .filter(id => Number.isInteger(id) && id > 0);

    let correctCount = 0;
    if (questionIds.length) {
      const qRes = await pool.query(
        `SELECT id, correct_answer, option_a, option_b, option_c, option_d
         FROM questions
         WHERE id = ANY($1::int[]) AND exam_type = $2 AND (grade = $3 OR LOWER(grade) = 'all')`,
        [questionIds, examType, studentGrade]
      );
      const qMap = new Map(qRes.rows.map(r => [Number(r.id), r]));

      for (const [qIdStr, chosen] of Object.entries(answers)) {
        const qId = Number(qIdStr);
        const q = qMap.get(qId);
        if (!q) continue;

        const chosenNorm = String(chosen || '').trim().toUpperCase();
        const expectedNorm = String(q.correct_answer || '').trim().toUpperCase();
        const optText = q[`option_${chosenNorm.toLowerCase()}`];

        if (
          chosenNorm === expectedNorm ||
          (optText && String(optText).trim().toUpperCase() === expectedNorm)
        ) {
          correctCount += 1;
        }
      }
    }

    const totalQuestions = Number(req.body.total_questions) || questionIds.length || 0;
    const score = correctCount * pointsPerQ;

    await pool.query(
      `INSERT INTO results (student_no, student_name, grade, section, academic_year, exam_type, score, total_questions, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [student.student_no, student.student_name, studentGrade, studentSection, academicYear, examType, score, totalQuestions, status]
    );

    await pool.query(
      `UPDATE exam_attempts
       SET answers = $6::jsonb, remaining_seconds = 0, status = $7, lock_reason = $8, updated_at = CURRENT_TIMESTAMP
       WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4 AND exam_type = $5`,
      [student.student_no, studentGrade, studentSection, academicYear, examType, JSON.stringify(answers), status, lockReason]
    );

    broadcastAdminEvent({
      type: 'exam_submitted',
      student_no: student.student_no,
      grade: studentGrade,
      section: studentSection,
      academic_year: academicYear,
      exam_type: examType,
      score,
      status
    });

    return res.json({
      ok: true,
      score,
      correct_count: correctCount,
      total_questions: totalQuestions,
      status
    });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Duplicate submission is not allowed.' });
    }
    console.error('exam/submit error:', err);
    return res.status(500).json({ error: 'Failed to submit exam.' });
  }
});

// ==========================================
// Admin Endpoints (Protected by Basic Auth)
// ==========================================

app.post('/api/admin/unlock-attempt', async (req, res) => {
  try {
    const studentNo = String(req.body.student_no ?? '').trim();
    const grade = normalizeGrade(req.body.grade);
    const section = normalizeSection(req.body.section);
    const academicYear = normalizeAcademicYear(req.body.academic_year);
    const examType = String(req.body.exam_type || '').toLowerCase();
    const resetTimer = Boolean(req.body.reset_timer);

    if (!studentNo || !grade || !section) {
      return res.status(400).json({ error: 'student_no, grade, and section are required.' });
    }

    const hasExam = examType && VALID_EXAM_TYPES.has(examType);

    if (hasExam) {
      await pool.query(
        `DELETE FROM results
         WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4 AND exam_type = $5 AND status = 'Locked'`,
        [studentNo, grade, section, academicYear, examType]
      );

      if (resetTimer) {
        await pool.query(
          `UPDATE exam_attempts
           SET question_ids = '[]'::jsonb,
               answers = '{}'::jsonb,
               current_index = 0,
               started_at = CURRENT_TIMESTAMP,
               locked_at = NULL,
               paused_seconds = 0,
               remaining_seconds = duration_minutes * 60,
               status = 'in_progress',
               lock_reason = '',
               updated_at = CURRENT_TIMESTAMP
           WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4 AND exam_type = $5`,
          [studentNo, grade, section, academicYear, examType]
        );
      } else {
        await pool.query(
          `UPDATE exam_attempts
           SET paused_seconds = COALESCE(paused_seconds, 0) +
             CASE
               WHEN locked_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - locked_at))::int)
               ELSE 0
             END,
               started_at = CASE
                 WHEN remaining_seconds IS NOT NULL THEN
                   CURRENT_TIMESTAMP - make_interval(secs => GREATEST(0, (duration_minutes * 60) - remaining_seconds))
                 ELSE started_at
               END,
               remaining_seconds = NULL,
               locked_at = NULL,
               status = 'in_progress',
               lock_reason = '',
               updated_at = CURRENT_TIMESTAMP
           WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4 AND exam_type = $5`,
          [studentNo, grade, section, academicYear, examType]
        );
      }
    } else {
      await pool.query(
        `DELETE FROM results
         WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4 AND status = 'Locked'`,
        [studentNo, grade, section, academicYear]
      );

      if (resetTimer) {
        await pool.query(
          `UPDATE exam_attempts
           SET question_ids = '[]'::jsonb,
               answers = '{}'::jsonb,
               current_index = 0,
               started_at = CURRENT_TIMESTAMP,
               locked_at = NULL,
               paused_seconds = 0,
               remaining_seconds = duration_minutes * 60,
               status = 'in_progress',
               lock_reason = '',
               updated_at = CURRENT_TIMESTAMP
           WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4`,
          [studentNo, grade, section, academicYear]
        );
      } else {
        await pool.query(
          `UPDATE exam_attempts
           SET paused_seconds = COALESCE(paused_seconds, 0) +
             CASE
               WHEN locked_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - locked_at))::int)
               ELSE 0
             END,
               started_at = CASE
                 WHEN remaining_seconds IS NOT NULL THEN
                   CURRENT_TIMESTAMP - make_interval(secs => GREATEST(0, (duration_minutes * 60) - remaining_seconds))
                 ELSE started_at
               END,
               remaining_seconds = NULL,
               locked_at = NULL,
               status = 'in_progress',
               lock_reason = '',
               updated_at = CURRENT_TIMESTAMP
           WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4`,
          [studentNo, grade, section, academicYear]
        );
      }
    }

    broadcastAdminEvent({
      type: 'attempt_unlocked',
      student_no: studentNo,
      grade,
      section,
      academic_year: academicYear,
      exam_type: examType || 'all',
      reset_timer: resetTimer
    });

    return res.json({ ok: true, reset_timer: resetTimer });
  } catch (err) {
    console.error('unlock-attempt error:', err);
    return res.status(500).json({ error: 'Failed to unlock student attempt.' });
  }
});

app.get('/api/admin/settings', async (req, res) => {
  try {
    const r = await pool.query(`SELECT * FROM exam_settings`);
    const out = {};
    for (const row of r.rows) {
      out[row.exam_type] = row;
    }
    return res.json(out);
  } catch (err) {
    console.error('settings get error:', err);
    return res.status(500).json({ error: 'Failed to load settings.' });
  }
});

app.post('/api/admin/settings', async (req, res) => {
  try {
    const exam_type = String(req.body.exam_type || 'test').toLowerCase();
    if (!VALID_EXAM_TYPES.has(exam_type)) {
      return res.status(400).json({ error: 'Invalid exam type.' });
    }
    const is_exam_active = Number(req.body.is_exam_active) === 1 ? 1 : 0;
    const question_count = Math.max(1, Number(req.body.question_count) || 10);
    const points_per_question = Math.max(0.5, Number(req.body.points_per_question) || 1);
    const duration_minutes = Math.max(1, Number(req.body.duration_minutes) || 12);
    const exam_pin = String(req.body.exam_pin || '1234').trim() || '1234';

    await pool.query(
      `INSERT INTO exam_settings (exam_type, is_exam_active, question_count, points_per_question, duration_minutes, exam_pin)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (exam_type) DO UPDATE SET
         is_exam_active = EXCLUDED.is_exam_active,
         question_count = EXCLUDED.question_count,
         points_per_question = EXCLUDED.points_per_question,
         duration_minutes = EXCLUDED.duration_minutes,
         exam_pin = EXCLUDED.exam_pin`,
      [exam_type, is_exam_active, question_count, points_per_question, duration_minutes, exam_pin]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error('settings post error:', err);
    return res.status(500).json({ error: 'Failed to save settings.' });
  }
});

app.get('/api/admin/classes', async (req, res) => {
  try {
    const academicYear = String(req.query.academic_year || '').trim();
    const r = academicYear
      ? await pool.query(
          `SELECT DISTINCT grade, section, academic_year
           FROM students
           WHERE academic_year = $1
           ORDER BY academic_year DESC, grade, section`,
          [academicYear]
        )
      : await pool.query(
          `SELECT DISTINCT grade, section, academic_year
           FROM students
           ORDER BY academic_year DESC, grade, section`
        );
    return res.json({ classes: r.rows });
  } catch (err) {
    console.error('classes error:', err);
    return res.status(500).json({ error: 'Failed to load classes.' });
  }
});

app.post('/api/admin/students-bulk', async (req, res) => {
  try {
    const academicYear = normalizeAcademicYear(req.body.academic_year);
    const mode = String(req.body.mode || 'insert').toLowerCase();
    const list = Array.isArray(req.body.students) ? req.body.students : [];
    let inserted = 0;

    for (const s of list) {
      const student_no = String(s.student_no ?? '').trim();
      const student_name = String(s.student_name ?? '').trim();
      const sex = String(s.sex ?? '').trim();
      const grade = normalizeGrade(s.grade);
      const section = normalizeSection(s.section);
      const rowYear = normalizeAcademicYear(s.academic_year ?? academicYear);
      const providedPwd = String(s.student_password ?? s.password ?? '').trim();

      if (!student_no || !student_name || !grade || !section) continue;

      if (mode === 'update') {
        const existing = await pool.query(
          `SELECT student_password
           FROM students
           WHERE student_no = $1 AND grade = $2 AND UPPER(section) = $3 AND academic_year = $4`,
          [student_no, grade, section, rowYear]
        );
        const finalPwd =
          providedPwd ||
          existing.rows[0]?.student_password ||
          generateStudentPassword();

        await pool.query(
          `INSERT INTO students (student_no, student_name, sex, grade, section, academic_year, student_password)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (student_no, grade, section, academic_year) DO UPDATE SET
             student_name = EXCLUDED.student_name,
             sex = EXCLUDED.sex,
             student_password = EXCLUDED.student_password`,
          [student_no, student_name, sex, grade, section, rowYear, finalPwd]
        );

        await pool.query(
          `UPDATE results
           SET student_name = $1
           WHERE student_no = $2 AND grade = $3 AND UPPER(section) = $4 AND academic_year = $5`,
          [student_name, student_no, grade, section, rowYear]
        );
      } else {
        const finalPwd = providedPwd || generateStudentPassword();
        await pool.query(
          `INSERT INTO students (student_no, student_name, sex, grade, section, academic_year, student_password)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (student_no, grade, section, academic_year) DO UPDATE SET
             student_name = EXCLUDED.student_name,
             sex = EXCLUDED.sex,
             student_password = CASE
               WHEN EXCLUDED.student_password <> '' THEN EXCLUDED.student_password
               ELSE students.student_password
             END`,
          [student_no, student_name, sex, grade, section, rowYear, finalPwd]
        );
      }

      inserted += 1;
    }

    return res.json({ inserted, mode, academic_year: academicYear });
  } catch (err) {
    console.error('students-bulk error:', err);
    return res.status(500).json({ error: 'Failed to import students.' });
  }
});

app.get('/api/admin/students-count', async (req, res) => {
  try {
    const academicYear = String(req.query.academic_year || '').trim();
    const r = academicYear
      ? await pool.query(
          `SELECT academic_year, grade, section, COUNT(*)::int AS cnt
           FROM students
           WHERE academic_year = $1
           GROUP BY academic_year, grade, section
           ORDER BY academic_year DESC, grade, section`,
          [academicYear]
        )
      : await pool.query(
          `SELECT academic_year, grade, section, COUNT(*)::int AS cnt
           FROM students
           GROUP BY academic_year, grade, section
           ORDER BY academic_year DESC, grade, section`
        );
    return res.json({ rows: r.rows });
  } catch (err) {
    console.error('students-count error:', err);
    return res.status(500).json({ error: 'Failed to load student summary.' });
  }
});

app.post('/api/admin/students-clear', async (req, res) => {
  try {
    const academicYear = String(req.body.academic_year || '').trim();
    if (academicYear) {
      await pool.query(`DELETE FROM exam_attempts WHERE academic_year = $1`, [academicYear]);
      await pool.query(`DELETE FROM results WHERE academic_year = $1`, [academicYear]);
      await pool.query(`DELETE FROM students WHERE academic_year = $1`, [academicYear]);
    } else {
      await pool.query(`DELETE FROM exam_attempts`);
      await pool.query(`DELETE FROM results`);
      await pool.query(`DELETE FROM students`);
    }
    return res.json({ ok: true, academic_year: academicYear || 'all' });
  } catch (err) {
    console.error('students-clear error:', err);
    return res.status(500).json({ error: 'Failed to clear students.' });
  }
});

app.post('/api/admin/questions-bulk', async (req, res) => {
  const client = await pool.connect();
  try {
    const exam_type = String(req.body.exam_type || 'test').toLowerCase();
    const grade = normalizeGrade(req.body.grade);
    const questions = Array.isArray(req.body.questions) ? req.body.questions : [];

    if (!VALID_EXAM_TYPES.has(exam_type)) {
      return res.status(400).json({ error: 'Invalid exam type.' });
    }
    if (!grade) {
      return res.status(400).json({ error: 'Grade is required for question upload.' });
    }
    if (!questions.length) {
      return res.status(400).json({ error: 'No questions found in Excel file.' });
    }

    const cleaned = questions
      .map(q => ({
        question_text: String(q.question_text ?? q.Question ?? q.question ?? '').trim(),
        option_a: String(q.option_a ?? q.A ?? q.a ?? '').trim(),
        option_b: String(q.option_b ?? q.B ?? q.b ?? '').trim(),
        option_c: String(q.option_c ?? q.C ?? q.c ?? '').trim(),
        option_d: String(q.option_d ?? q.D ?? q.d ?? '').trim(),
        correct_answer: String(q.correct_answer ?? q.Answer ?? q.answer ?? '').trim().toUpperCase(),
        grade: normalizeGrade(q.grade ?? grade) || grade
      }))
      .filter(q => q.question_text && q.option_a && q.option_b && q.correct_answer);

    if (!cleaned.length) {
      return res.status(400).json({ error: 'No valid question rows found.' });
    }

    const targetGrades = [...new Set([grade, ...cleaned.map(q => q.grade)])];

    await client.query('BEGIN');

    const delRes = await client.query(
      `DELETE FROM questions
       WHERE exam_type = $1
         AND (grade = ANY($2::text[]) OR LOWER(grade) = 'all')`,
      [exam_type, targetGrades]
    );

    const insertSql = `
      INSERT INTO questions (exam_type, grade, question_text, option_a, option_b, option_c, option_d, correct_answer)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `;
    for (const q of cleaned) {
      await client.query(insertSql, [
        exam_type,
        q.grade,
        q.question_text,
        q.option_a,
        q.option_b,
        q.option_c,
        q.option_d,
        q.correct_answer
      ]);
    }

    await client.query('COMMIT');
    return res.json({
      replaced: delRes.rowCount || 0,
      inserted: cleaned.length,
      exam_type,
      grade
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('questions-bulk error:', err);
    return res.status(500).json({ error: 'Failed to import questions.' });
  } finally {
    client.release();
  }
});

app.get('/api/admin/questions', async (req, res) => {
  try {
    const examType = String(req.query.exam_type || 'test').toLowerCase();
    const grade = String(req.query.grade || '').trim();
    const search = String(req.query.search || '').trim().toLowerCase();

    if (!VALID_EXAM_TYPES.has(examType)) {
      return res.status(400).json({ error: 'Invalid exam type.' });
    }

    const params = [examType];
    let sql = `
      SELECT id, exam_type, grade, question_text, option_a, option_b, option_c, option_d, correct_answer
      FROM questions
      WHERE exam_type = $1
    `;

    if (grade && grade !== 'all') {
      params.push(normalizeGrade(grade));
      sql += ` AND grade = $${params.length}`;
    }

    sql += ` ORDER BY grade ASC, id ASC`;

    const r = await pool.query(sql, params);
    let rows = r.rows;

    if (search) {
      rows = rows.filter(q =>
        `${q.question_text} ${q.option_a} ${q.option_b} ${q.option_c} ${q.option_d} ${q.correct_answer}`
          .toLowerCase()
          .includes(search)
      );
    }

    return res.json({ questions: rows });
  } catch (err) {
    console.error('questions list error:', err);
    return res.status(500).json({ error: 'Failed to load questions.' });
  }
});

app.delete('/api/admin/questions/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid question ID.' });
    }
    await pool.query(`DELETE FROM questions WHERE id = $1`, [id]);
    return res.json({ ok: true });
  } catch (err) {
    console.error('question delete error:', err);
    return res.status(500).json({ error: 'Failed to delete question.' });
  }
});

async function buildAggregatedResults(query) {
  const grade = normalizeGrade(query.grade);
  const section = normalizeSection(query.section);
  const academicYear = String(query.academic_year || '').trim();
  const examType = String(query.exam_type || 'all').toLowerCase();
  const statusFilter = String(query.status || 'all');
  const search = String(query.search || '').trim().toLowerCase();

  const stRows = await pool.query(
    `SELECT student_no, student_name, student_password, sex, grade, section, academic_year
     FROM students
     WHERE ($1 = '' OR grade = $1)
       AND ($2 = '' OR UPPER(section) = $2)
       AND ($3 = '' OR academic_year = $3)
     ORDER BY CAST(NULLIF(regexp_replace(student_no, '[^0-9]', '', 'g'), '') AS INTEGER), student_no`,
    [grade, section, academicYear]
  );

  const resRows = await pool.query(
    `SELECT student_no, grade, section, academic_year, exam_type, score, status
     FROM results
     WHERE ($1 = '' OR grade = $1)
       AND ($2 = '' OR UPPER(section) = $2)
       AND ($3 = '' OR academic_year = $3)`,
    [grade, section, academicYear]
  );

  const attRows = await pool.query(
    `SELECT student_no, grade, section, academic_year, exam_type, status
     FROM exam_attempts
     WHERE ($1 = '' OR grade = $1)
       AND ($2 = '' OR UPPER(section) = $2)
       AND ($3 = '' OR academic_year = $3)
       AND status = 'Locked'`,
    [grade, section, academicYear]
  );

  const mapByStudent = new Map();
  for (const r of resRows.rows) {
    const key = `${r.student_no}|${normalizeGrade(r.grade)}|${normalizeSection(r.section)}|${normalizeAcademicYear(r.academic_year)}`;
    if (!mapByStudent.has(key)) mapByStudent.set(key, {});
    mapByStudent.get(key)[r.exam_type] = r;
  }

  const lockedMapByStudent = new Map();
  for (const a of attRows.rows) {
    const key = `${a.student_no}|${normalizeGrade(a.grade)}|${normalizeSection(a.section)}|${normalizeAcademicYear(a.academic_year)}`;
    if (!lockedMapByStudent.has(key)) lockedMapByStudent.set(key, new Set());
    lockedMapByStudent.get(key).add(a.exam_type);
  }

  const out = [];
  for (const s of stRows.rows) {
    const sGrade = normalizeGrade(s.grade);
    const sSection = normalizeSection(s.section);
    const sYear = normalizeAcademicYear(s.academic_year);
    const key = `${s.student_no}|${sGrade}|${sSection}|${sYear}`;
    const rec = mapByStudent.get(key) || {};
    const lockedSet = lockedMapByStudent.get(key) || new Set();

    if (search) {
      const hay = `${s.student_no} ${s.student_name}`.toLowerCase();
      if (!hay.includes(search)) continue;
    }

    const testScore = rec.test ? Number(rec.test.score) : null;
    const midScore = rec.mid ? Number(rec.mid.score) : null;
    const finalScore = rec.final ? Number(rec.final.score) : null;
    const totalScore = (testScore ?? 0) + (midScore ?? 0) + (finalScore ?? 0);

    const lockedExamTypes = ['test', 'mid', 'final'].filter(
      t => rec[t]?.status === 'Locked' || lockedSet.has(t)
    );
    const statuses = [
      rec.test?.status,
      rec.mid?.status,
      rec.final?.status,
      ...(lockedExamTypes.length ? ['Locked'] : [])
    ].filter(Boolean);
    const hasLocked = lockedExamTypes.length > 0;
    const statusSummary = statuses.length ? [...new Set(statuses)].join(', ') : '-';

    if (examType !== 'all' && !rec[examType] && !lockedSet.has(examType)) continue;
    if (statusFilter !== 'all' && !statuses.includes(statusFilter)) continue;

    out.push({
      student_no: s.student_no,
      student_password: s.student_password || '',
      student_name: s.student_name,
      sex: String(s.sex || '').trim(),
      grade: sGrade,
      section: sSection,
      academic_year: sYear,
      test_score: testScore,
      mid_score: midScore,
      final_score: finalScore,
      total_score: totalScore,
      has_locked: hasLocked,
      locked_exam_types: lockedExamTypes,
      status_summary: statusSummary
    });
  }

  return out;
}

function computeConditionalAnalysis(rows, opts = {}) {
  const maxScore = Math.max(1, Number(opts.max_score) || 100);
  const lowMax = Number.isFinite(Number(opts.low_max)) ? Number(opts.low_max) : 49;
  const midMin = Number.isFinite(Number(opts.mid_min)) ? Number(opts.mid_min) : 50;
  const midMax = Number.isFinite(Number(opts.mid_max)) ? Number(opts.mid_max) : 75;
  const highMin = Number.isFinite(Number(opts.high_min)) ? Number(opts.high_min) : 75;
  const scoreSource = String(opts.score_source || 'auto').toLowerCase();
  const examType = String(opts.exam_type || 'all').toLowerCase();

  const bucket = () => ({ M: 0, F: 0, T: 0 });
  const analysis = {
    total: bucket(),
    low: bucket(),
    mid: bucket(),
    high: bucket(),
    dropOut: bucket(),
    incomplete: bucket(),
    ungraded: bucket()
  };

  for (const r of rows) {
    const sex = String(r.sex || '').trim().toUpperCase();
    const isM = sex === 'M' || sex === 'MALE';
    const isF = sex === 'F' || sex === 'FEMALE';
    const add = (b) => {
      b.T += 1;
      if (isM) b.M += 1;
      if (isF) b.F += 1;
    };

    add(analysis.total);

    const statusUpper = String(r.status_summary || '').toUpperCase();
    const tokens = statusUpper.split(/[^A-Z]+/).filter(Boolean);
    if (tokens.includes('DO') || statusUpper.includes('DROP')) {
      add(analysis.dropOut);
      continue;
    }
    if (tokens.includes('I') || statusUpper.includes('INCOMPLETE')) {
      add(analysis.incomplete);
      continue;
    }

    let rawScore = null;
    if (scoreSource === 'test') rawScore = r.test_score;
    else if (scoreSource === 'mid') rawScore = r.mid_score;
    else if (scoreSource === 'final') rawScore = r.final_score;
    else if (scoreSource === 'total') rawScore = r.total_score;
    else {
      if (examType === 'test') rawScore = r.test_score;
      else if (examType === 'mid') rawScore = r.mid_score;
      else if (examType === 'final') rawScore = r.final_score;
      else {
        const present = [r.test_score, r.mid_score, r.final_score]
          .filter(v => v !== null && v !== undefined);
        if (present.length) {
          rawScore = present.reduce((a, b) => a + Number(b), 0) / present.length;
        }
      }
    }

    if (rawScore === null || rawScore === undefined || Number.isNaN(Number(rawScore))) {
      add(analysis.ungraded);
      continue;
    }

    const pct = (Number(rawScore) / maxScore) * 100;
    if (pct <= lowMax) add(analysis.low);
    else if (pct >= midMin && pct < midMax) add(analysis.mid);
    if (pct >= highMin) add(analysis.high);
  }

  return {
    conditions: {
      max_score: maxScore,
      low_max: lowMax,
      mid_min: midMin,
      mid_max: midMax,
      high_min: highMin,
      score_source: scoreSource
    },
    analysis
  };
}

app.get('/api/admin/results', async (req, res) => {
  try {
    const rows = await buildAggregatedResults(req.query);
    return res.json({ rows });
  } catch (err) {
    console.error('results error:', err);
    return res.status(500).json({ error: 'Failed to load results.' });
  }
});

app.get('/api/admin/result-analysis', async (req, res) => {
  try {
    const rows = await buildAggregatedResults(req.query);
    const result = computeConditionalAnalysis(rows, req.query);
    return res.json({ count: rows.length, ...result });
  } catch (err) {
    console.error('result-analysis error:', err);
    return res.status(500).json({ error: 'Failed to compute conditional analysis.' });
  }
});

app.get('/api/admin/export-excel', async (req, res) => {
  try {
    const rows = await buildAggregatedResults(req.query);
    const sheetData = rows.map(r => ({
      Password: r.student_password,
      NO: r.student_no,
      'Student Name': r.student_name,
      Sex: r.sex,
      Grade: r.grade,
      Section: r.section,
      'Academic Year': r.academic_year,
      Test: r.test_score ?? '',
      Mid: r.mid_score ?? '',
      Final: r.final_score ?? '',
      Total: r.total_score,
      Status: r.status_summary
    }));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(sheetData);
    XLSX.utils.book_append_sheet(wb, ws, 'Results');

    const { conditions, analysis } = computeConditionalAnalysis(rows, req.query);
    const analysisSheetData = [
      { Category: 'Total', M: analysis.total.M, F: analysis.total.F, T: analysis.total.T, Condition: `Max ${conditions.max_score} (${conditions.score_source})` },
      { Category: `<= ${conditions.low_max}`, M: analysis.low.M, F: analysis.low.F, T: analysis.low.T, Condition: `pct <= ${conditions.low_max}` },
      { Category: `B/N ${conditions.mid_min} and < ${conditions.mid_max}`, M: analysis.mid.M, F: analysis.mid.F, T: analysis.mid.T, Condition: `${conditions.mid_min} <= pct < ${conditions.mid_max}` },
      { Category: `>= ${conditions.high_min}`, M: analysis.high.M, F: analysis.high.F, T: analysis.high.T, Condition: `pct >= ${conditions.high_min}` },
      { Category: 'Drop Out (DO)', M: analysis.dropOut.M, F: analysis.dropOut.F, T: analysis.dropOut.T, Condition: 'Status DO' },
      { Category: 'Incomplete (I)', M: analysis.incomplete.M, F: analysis.incomplete.F, T: analysis.incomplete.T, Condition: 'Status I' },
      { Category: 'Ungraded', M: analysis.ungraded.M, F: analysis.ungraded.F, T: analysis.ungraded.T, Condition: 'No score yet' }
    ];
    const wsAnalysis = XLSX.utils.json_to_sheet(analysisSheetData);
    XLSX.utils.book_append_sheet(wb, wsAnalysis, 'Analysis');

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="exam-results.xlsx"');
    return res.send(buf);
  } catch (err) {
    console.error('export-excel error:', err);
    return res.status(500).json({ error: 'Failed to export Excel.' });
  }
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Exam portal running on port ${PORT}`);
    });
  })
  .catch(err => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });