# TECHNOLAB

Prototype platform for practical vocational learning. The existing interactive tree and simulator bundle remain in `index.html`; the Express API adds accounts, student and teacher roles, PostgreSQL storage, groups, assignments, a profession catalog, lesson modules, simulator records, and 3D model links.

## Run locally

Requirements: Node.js 20+ and PostgreSQL 16 (or Docker Desktop).

1. Copy `.env.example` to `.env` and set a long random `SESSION_SECRET` and private `TEACHER_INVITE_CODE`.
2. Create a PostgreSQL database named `technolab` and configure `DATABASE_URL` in `.env`.
3. Install packages with `npm install`.
4. Start with `npm start` and open `http://localhost:3000`.

The schema and four technical college program cards are initialized on startup. Never commit `.env` or share the teacher invite code publicly.

## Accounts and learning flow

- Students register with email and password, join a teacher's group by code, study topics and simulator activities, submit assignment answers, and see progress and feedback.
- Teachers register with the private invitation code, create groups, assign practice, review submissions, and add professions, topics, simulator links, and GLB/GLTF models.
- Student progress and assignment submissions are stored in PostgreSQL. Teacher dashboards show group activity, student progress, practice counts, and reviewed work.

3D models must be hosted over HTTPS on a server that allows browser access (CORS). The student catalog renders model URLs using Google's `<model-viewer>` web component.

## Data tables

`users`, `professions`, `learning_modules`, `simulators`, `class_groups`, `group_members`, `assignments`, `assignment_submissions`, `lesson_progress`, and `simulator_attempts`.

The existing embedded demo professions and simulators remain available. The college program records are starting points; map lesson contents to the actual college study plans before treating them as final curriculum.
