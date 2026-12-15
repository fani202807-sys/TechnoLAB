require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');
const { rateLimit } = require('express-rate-limit');

const app = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const port = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

if (!process.env.SESSION_SECRET || !process.env.DATABASE_URL) {
  console.error('Set DATABASE_URL and SESSION_SECRET in .env before starting TECHNOLAB.');
  process.exit(1);
}

app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '1mb' }));
app.use(session({
  store: new pgSession({ pool, createTableIfMissing: true }),
  name: 'technolab.sid',
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: isProduction, maxAge: 1000 * 60 * 60 * 12 }
}));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
const requireAuth = (req, res, next) => req.session.user ? next() : res.status(401).json({ error: 'Войдите в аккаунт, чтобы продолжить.' });
const requireRole = role => (req, res, next) => req.session.user?.role === role
  ? next()
  : res.status(403).json({ error: 'Недостаточно прав для этого действия.' });

app.get('/api/health', async (_req, res) => {
  try { await pool.query('SELECT 1'); res.json({ status: 'ok' }); }
  catch { res.status(503).json({ status: 'database_unavailable' }); }
});

app.post('/api/auth/register', authLimiter, async (req, res, next) => {
  try {
    const { fullName, email, password, role = 'student', inviteCode } = req.body || {};
    if (!fullName?.trim() || !email?.trim() || typeof password !== 'string' || password.length < 10) {
      return res.status(400).json({ error: 'Укажите имя, почту и пароль не короче 10 символов.' });
    }
    if (!['student', 'teacher'].includes(role)) return res.status(400).json({ error: 'Неизвестная роль.' });
    if (role === 'teacher' && (!process.env.TEACHER_INVITE_CODE || inviteCode !== process.env.TEACHER_INVITE_CODE)) {
      return res.status(403).json({ error: 'Для регистрации преподавателя нужен код приглашения колледжа.' });
    }
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      'INSERT INTO users (full_name, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id, full_name, email, role',
      [fullName.trim(), email.trim().toLowerCase(), passwordHash, role]
    );
    const row = result.rows[0];
    req.session.user = { id: row.id, name: row.full_name, email: row.email, role: row.role };
    res.status(201).json({ user: req.session.user });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Аккаунт с такой почтой уже существует.' });
    next(error);
  }
});

app.post('/api/auth/login', authLimiter, async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    const result = await pool.query('SELECT id, full_name, email, role, password_hash FROM users WHERE email = $1', [String(email || '').trim().toLowerCase()]);
    const row = result.rows[0];
    if (!row || !await bcrypt.compare(String(password || ''), row.password_hash)) {
      return res.status(401).json({ error: 'Почта или пароль указаны неверно.' });
    }
    req.session.regenerate(error => {
      if (error) return next(error);
      req.session.user = { id: row.id, name: row.full_name, email: row.email, role: row.role };
      req.session.save(saveError => saveError ? next(saveError) : res.json({ user: req.session.user }));
    });
  } catch (error) { next(error); }
});

app.get('/api/auth/me', (req, res) => res.json({ user: req.session.user || null }));
app.post('/api/auth/logout', (req, res, next) => req.session.destroy(error => {
  if (error) return next(error);
  res.clearCookie('technolab.sid', { httpOnly: true, sameSite: 'lax', secure: isProduction });
  res.status(204).end();
}));

app.get('/api/professions', async (_req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT id, slug, title, summary, icon, model_url FROM professions WHERE published = true ORDER BY title');
    res.json({ professions: rows });
  } catch (error) { next(error); }
});

app.get('/api/teacher/professions', requireAuth, requireRole('teacher'), async (_req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT id, slug, title, summary, icon, model_url, published FROM professions ORDER BY created_at DESC');
    res.json({ professions: rows });
  } catch (error) { next(error); }
});

app.post('/api/professions', requireAuth, requireRole('teacher'), async (req, res, next) => {
  try {
    const { slug, title, summary = '', icon = '🧰', modelUrl = null, published = false } = req.body || {};
    if (!/^[a-z0-9-]{2,60}$/.test(slug || '') || !title?.trim()) return res.status(400).json({ error: 'Нужны название и короткий латинский slug профессии.' });
    const { rows } = await pool.query(
      'INSERT INTO professions (slug, title, summary, icon, model_url, created_by, published) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, slug, title, summary, icon, model_url, published',
      [slug, title.trim(), summary.trim(), icon, modelUrl, req.session.user.id, Boolean(published)]
    );
    res.status(201).json({ profession: rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Профессия с таким slug уже существует.' });
    next(error);
  }
});

app.get('/api/progress', requireAuth, requireRole('student'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT lp.module_id, lp.status, lp.score, lp.minutes_spent, lp.updated_at
       FROM lesson_progress lp WHERE lp.student_id = $1 ORDER BY lp.updated_at DESC`, [req.session.user.id]
    );
    res.json({ progress: rows });
  } catch (error) { next(error); }
});

app.get('/api/student/state', requireAuth, requireRole('student'), async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT student_state FROM users WHERE id = $1', [req.session.user.id]);
    res.json({ state: rows[0]?.student_state || {} });
  } catch (error) { next(error); }
});

app.put('/api/student/state', requireAuth, requireRole('student'), async (req, res, next) => {
  try {
    const state = req.body?.state;
    if (!state || typeof state !== 'object' || Array.isArray(state)) return res.status(400).json({ error: 'Некорректные данные прогресса.' });
    const safeState = {
      role: String(state.role || ''), xp: Math.max(0, Math.min(10000000, Number(state.xp) || 0)),
      streak: Math.max(0, Math.min(3650, Number(state.streak) || 0)),
      simulatorRuns: Math.max(0, Math.min(1000000, Number(state.simulatorRuns) || 0)),
      progress: state.progress && typeof state.progress === 'object' ? state.progress : {},
      achievements: Array.isArray(state.achievements) ? state.achievements.slice(0, 200) : [],
      goal: String(state.goal || '').slice(0, 500), updatedAt: new Date().toISOString()
    };
    await pool.query('UPDATE users SET student_state = $1 WHERE id = $2', [JSON.stringify(safeState), req.session.user.id]);
    res.json({ saved: true, updatedAt: safeState.updatedAt });
  } catch (error) { next(error); }
});

app.put('/api/progress/:moduleId', requireAuth, requireRole('student'), async (req, res, next) => {
  try {
    const { status, score, minutesSpent = 0 } = req.body || {};
    if (!['started', 'completed', 'needs_review'].includes(status) || !Number.isInteger(minutesSpent) || minutesSpent < 0) {
      return res.status(400).json({ error: 'Некорректный статус или время обучения.' });
    }
    const { rows } = await pool.query(
      `INSERT INTO lesson_progress (student_id, module_id, status, score, minutes_spent)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (student_id, module_id) DO UPDATE SET status = EXCLUDED.status, score = EXCLUDED.score,
       minutes_spent = GREATEST(lesson_progress.minutes_spent, EXCLUDED.minutes_spent), updated_at = now()
       RETURNING module_id, status, score, minutes_spent, updated_at`,
      [req.session.user.id, req.params.moduleId, status, Number.isFinite(score) ? score : null, minutesSpent]
    );
    res.json({ progress: rows[0] });
  } catch (error) { next(error); }
});

app.get('/api/teacher/dashboard', requireAuth, requireRole('teacher'), async (req, res, next) => {
  try {
    const [groups, assignments, students] = await Promise.all([
      pool.query(`SELECT g.id, g.title, g.join_code, p.title AS profession, count(gm.student_id)::int AS student_count
                  FROM class_groups g LEFT JOIN professions p ON p.id = g.profession_id
                  LEFT JOIN group_members gm ON gm.group_id = g.id WHERE g.teacher_id = $1
                  GROUP BY g.id, p.title ORDER BY g.created_at DESC`, [req.session.user.id]),
      pool.query(`SELECT a.id, a.title, a.due_at, g.title AS group_title, count(gm.student_id)::int AS student_count
                  FROM assignments a JOIN class_groups g ON g.id = a.group_id
                  LEFT JOIN group_members gm ON gm.group_id = g.id WHERE g.teacher_id = $1
                  GROUP BY a.id, g.title ORDER BY a.created_at DESC LIMIT 20`, [req.session.user.id]),
      pool.query(`SELECT u.id, u.full_name, u.email, g.title AS group_title,
                    COALESCE((u.student_state->>'xp')::int, 0) AS xp,
                    COALESCE((u.student_state->>'simulatorRuns')::int, 0) AS simulator_runs,
                    COALESCE(u.student_state->>'role', '') AS profession,
                    (SELECT count(*)::int FROM jsonb_each(u.student_state->'progress') AS p,
                       jsonb_each(p.value) AS lesson WHERE lesson.value->>'status' IN ('passed', 'review')) AS modules_touched,
                    count(DISTINCT sa.id)::int AS simulator_attempts
                  FROM class_groups g JOIN group_members gm ON gm.group_id = g.id
                  JOIN users u ON u.id = gm.student_id
                  LEFT JOIN simulator_attempts sa ON sa.student_id = u.id
                  WHERE g.teacher_id = $1 GROUP BY u.id, g.title ORDER BY u.full_name`, [req.session.user.id])
    ]);
    res.json({ groups: groups.rows, assignments: assignments.rows, students: students.rows });
  } catch (error) { next(error); }
});

app.post('/api/teacher/groups', requireAuth, requireRole('teacher'), async (req, res, next) => {
  try {
    const { title, professionId = null } = req.body || {};
    if (!title?.trim()) return res.status(400).json({ error: 'Укажите название группы.' });
    const { rows } = await pool.query(
      'INSERT INTO class_groups (teacher_id, title, profession_id) VALUES ($1, $2, $3) RETURNING id, title, join_code, profession_id',
      [req.session.user.id, title.trim(), professionId]
    );
    res.status(201).json({ group: rows[0] });
  } catch (error) { next(error); }
});

app.post('/api/student/groups/join', requireAuth, requireRole('student'), async (req, res, next) => {
  try {
    const code = String(req.body?.joinCode || '').trim().toUpperCase();
    const group = await pool.query('SELECT id FROM class_groups WHERE join_code = $1', [code]);
    if (!group.rows[0]) return res.status(404).json({ error: 'Группа с таким кодом не найдена.' });
    await pool.query('INSERT INTO group_members (group_id, student_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [group.rows[0].id, req.session.user.id]);
    res.status(201).json({ joined: true });
  } catch (error) { next(error); }
});

app.get('/api/student/assignments', requireAuth, requireRole('student'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.id, a.title, a.instructions, a.due_at, g.title AS group_title,
              p.title AS profession, lm.title AS module_title, s.title AS simulator_title
       FROM group_members gm JOIN assignments a ON a.group_id = gm.group_id
       JOIN class_groups g ON g.id = gm.group_id
       LEFT JOIN professions p ON p.id = g.profession_id
       LEFT JOIN learning_modules lm ON lm.id = a.module_id
       LEFT JOIN simulators s ON s.id = a.simulator_id
       WHERE gm.student_id = $1 ORDER BY a.created_at DESC`, [req.session.user.id]
    );
    res.json({ assignments: rows });
  } catch (error) { next(error); }
});

app.post('/api/teacher/assignments', requireAuth, requireRole('teacher'), async (req, res, next) => {
  try {
    const { groupId, title, instructions = '', dueAt = null } = req.body || {};
    if (!groupId || !title?.trim()) return res.status(400).json({ error: 'Выберите группу и укажите название задания.' });
    const { rows } = await pool.query(
      `INSERT INTO assignments (group_id, title, instructions, due_at)
       SELECT id, $2, $3, $4 FROM class_groups WHERE id = $1 AND teacher_id = $5
       RETURNING id, group_id, title, instructions, due_at`,
      [groupId, title.trim(), instructions.trim(), dueAt, req.session.user.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Группа не найдена в вашем кабинете.' });
    res.status(201).json({ assignment: rows[0] });
  } catch (error) { next(error); }
});

app.post('/api/teacher/modules', requireAuth, requireRole('teacher'), async (req, res, next) => {
  try {
    const { professionId, title, description = '', position = 0, content = {} } = req.body || {};
    if (!professionId || !title?.trim() || !Number.isInteger(position) || position < 0 || typeof content !== 'object' || Array.isArray(content)) {
      return res.status(400).json({ error: 'Укажите направление, название, номер и объект с содержанием модуля.' });
    }
    const { rows } = await pool.query(
      `INSERT INTO learning_modules (profession_id, title, description, position, content)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, profession_id, title, description, position, content`,
      [professionId, title.trim(), description.trim(), position, JSON.stringify(content)]
    );
    res.status(201).json({ module: rows[0] });
  } catch (error) { next(error); }
});

app.post('/api/teacher/simulators', requireAuth, requireRole('teacher'), async (req, res, next) => {
  try {
    const { professionId, moduleId = null, slug, title, description = '', modelUrl = null, launchUrl = null } = req.body || {};
    if (!professionId || !/^[a-z0-9-]{2,80}$/.test(slug || '') || !title?.trim()) {
      return res.status(400).json({ error: 'Укажите направление, название и короткий латинский код симулятора.' });
    }
    const { rows } = await pool.query(
      `INSERT INTO simulators (profession_id, module_id, slug, title, description, model_url, launch_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, profession_id, module_id, slug, title, description, model_url, launch_url, published`,
      [professionId, moduleId, slug, title.trim(), description.trim(), modelUrl, launchUrl]
    );
    res.status(201).json({ simulator: rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Симулятор с таким кодом уже существует.' });
    next(error);
  }
});

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(__dirname, 'index.html'));
});
app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: 'Не удалось выполнить запрос. Повторите попытку позже.' });
});

async function start() {
  const schema = fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf8');
  await pool.query(schema);
  app.listen(port, () => console.log(`TECHNOLAB listening on http://localhost:${port}`));
}

start().catch(error => { console.error('Database startup failed:', error.message); process.exit(1); });
