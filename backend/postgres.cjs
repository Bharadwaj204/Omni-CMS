// Optional Neon backend. Run npm ci && npm install --no-save pg@8, then node postgres.cjs.
// Leave the original MongoDB server untouched. Credentials belong in the host environment.
'use strict';
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const { randomUUID, createHash, timingSafeEqual } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { aiGeneratePage } = require('./src/controllers/pageController');
const { OMNI_DATABASE_URL, OMNI_EDITOR_PASSWORD, OMNI_SESSION_SECRET, PORT = 5000 } = process.env;
if (!OMNI_DATABASE_URL || ![OMNI_EDITOR_PASSWORD, OMNI_SESSION_SECRET].every(s => s && s.length >= 24)) {
  throw Error('Configure the three OMNI environment variables before starting');
}
const url = new URL(OMNI_DATABASE_URL);
if (!url.hostname.endsWith('.neon.tech')) throw Error('Expected a Neon database');
url.searchParams.set('sslmode','verify-full');
const pool = new Pool({connectionString:url.href, max:4, connectionTimeoutMillis:12000, idleTimeoutMillis:15000});
pool.on('error', () => console.warn('Database pool connection interrupted'));
const app = express();
app.disable('x-powered-by');
app.use(cors({origin:['https://omni-cms-admin.onrender.com','https://omni-cms-public.onrender.com']}));
app.use(express.json({limit:'1mb'}));
const api = express.Router();
app.use('/api/v1',api);
const wrap = fn => (req,res,next) => Promise.resolve(fn(req,res,next)).catch(next);
const fail = (res,status,message) => res.status(status).json({success:false,message});
const profile = {id:'editor', _id:'editor', username:'editor',email:'editor@example.invalid'};
const digest = v => createHash('sha256').update(v).digest();
const auth = (req,res,next) => {
  try {
    const claims = jwt.verify((req.get('Authorization')||'').replace(/^Bearer /,''),OMNI_SESSION_SECRET,{algorithms:['HS256'],issuer:'omni-cms'});
    if (claims.sub !== profile.id) return fail(res,401,'Sign in required');
  } catch { return fail(res,401,'Sign in required'); }
  next();
};
api.use('/auth', (req,res,next) => { res.set('Cache-Control','no-store'); next(); });
api.post('/auth/login',(req,res) => {
  const {emailOrUsername,password} = req.body || {};
  if (typeof password !== 'string' || !timingSafeEqual(digest(password),digest(OMNI_EDITOR_PASSWORD)) || emailOrUsername !== profile.username) return fail(res,401,'Invalid credentials');
  const token = jwt.sign({},OMNI_SESSION_SECRET,{subject:profile.id,issuer:'omni-cms',expiresIn:'4h'});
  res.json({success:true,admin:profile,token});
});
api.get('/auth/me',auth,(req,res) => res.json({success:true,admin:profile}));
const fields = 'id AS _id,slug,title,description,modified AS "updatedAt",created AS "createdAt"';
const blockTypes = new Set(['header','paragraph','list','table','equation','code']);
function pageFields(body) {
  const {title,slug,description='',blocks=[]} = body || {};
  if (typeof title !== 'string' || !title.trim() || typeof slug !== 'string' || !/^[a-z0-9_-]{1,180}$/i.test(slug) || typeof description !== 'string' || !Array.isArray(blocks) || !blocks.every(b => b && blockTypes.has(b.type) && b.data && typeof b.data === 'object')) return null;
  const normalized = blocks.map(({type,data},order) => ({_id:randomUUID(),type,data,order}));
  return [slug.toLowerCase(),title.trim(),description,JSON.stringify(normalized)];
}
const insert = 'INSERT INTO omni_pages(slug,title,description,blocks) VALUES($1,$2,$3,$4)';
const routes = '/content/pages';
api.get(routes,wrap(async (req,res) => {
  const {rows} = await pool.query('SELECT '+fields+' FROM omni_pages ORDER BY modified DESC,slug');
  res.json({success:true,count:rows.length,data:rows});
}));
api.get(routes+'/:slug',wrap(async (req,res) => {
  const {rows} = await pool.query('SELECT '+fields+',blocks FROM omni_pages WHERE slug=$1',[req.params.slug.toLowerCase()]);
  if (!rows.length) return fail(res,404,'Page not found');
  res.json({success:true,data:rows[0]});
}));
const save = wrap(async (req,res) => {
  const values = pageFields(req.body);
  if (!values) return fail(res,400,'Provide a title, a URL slug and valid blocks');
  const edit = req.method === 'PUT';
  const sql = edit ? 'UPDATE omni_pages SET slug=$1,title=$2,description=$3,blocks=$4,modified=now() WHERE id::text=$5' : insert;
  if (edit) values.push(req.params.id);
  const {rows} = await pool.query(sql+' RETURNING '+fields+',blocks', values);
  if (!rows.length) return fail(res,404,'Page not found');
  res.status(edit ? 200 : 201).json({success:true,data:rows[0]});
});
api.post(routes,auth,save);
api.put(routes+'/:id',auth,save);
api.delete(routes+'/:id',auth,wrap(async (req,res) => {
  const {rowCount} = await pool.query('DELETE FROM omni_pages WHERE id::text=$1',[req.params.id]);
  if (!rowCount) return fail(res,404,'Page not found');
  res.json({success:true,message:'Page deleted'});
}));
api.post('/content/ai-generate',auth,wrap(aiGeneratePage));
async function seed(db) {
  for (const p of samplePages) await db.query(insert+' ON CONFLICT(slug) DO NOTHING', pageFields(p));
}
api.post('/content/seed',auth,wrap(async (req,res) => {
  await seed(pool);
  res.json({success:true,message:'Added missing starter lessons'});
}));
app.get(['/', '/api/v1','/health'],wrap(async (req,res) => {
  await pool.query('SELECT 1 FROM omni_pages LIMIT 1');
  res.json({success:true,service:'Omni CMS',storage:'PostgreSQL'});
}));
app.use((err,req,res,next) => {
  if (err.code === '23505') return fail(res,409,'Slug already exists');
  if (err.status === 400 || err.status === 413) return fail(res,err.status,'Invalid request body');
  console.error('CMS request failed',err.code || err.name);
  fail(res,503,'Service temporarily unavailable');
});
async function start() {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(480231)');
    await db.query('CREATE TABLE IF NOT EXISTS omni_pages(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),slug text UNIQUE NOT NULL,title text NOT NULL,description text NOT NULL,blocks jsonb NOT NULL,modified timestamptz DEFAULT now(),created timestamptz DEFAULT now())');
    await db.query('CREATE TABLE IF NOT EXISTS omni_migrations(version integer PRIMARY KEY)');
    const {rowCount} = await db.query('INSERT INTO omni_migrations VALUES(1) ON CONFLICT DO NOTHING');
    if (rowCount) await seed(db);
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK'); throw e; }
  finally { db.release(); }
  app.listen(PORT,() => console.log('Omni CMS ready'));
}

// Original public lesson content from pageController.js
const samplePages = [
        {
          title: 'Introduction to Quantum Mechanics',
          slug: 'intro-quantum-mechanics',
          description: 'A comprehensive primer on quantum states, the wave equation, and basic observable systems.',
          blocks: [
            {
              type: 'header',
              order: 0,
              data: { text: 'Core Tenets of Quantum Mechanics' }
            },
            {
              type: 'paragraph',
              order: 1,
              data: { text: 'Quantum mechanics is a fundamental theory in physics that provides a description of the physical properties of nature at the scale of atoms and subatomic particles. Unlike classical mechanics, physical variables in quantum states do not take deterministic values, but rather form probability amplitudes governed by the wave equation. A classic expression of this is the time-dependent Schrödinger equation: $i\\hbar \\frac{\\partial}{\\partial t}\\Psi = \\hat{H}\\Psi$.' }
            },
            {
              type: 'header',
              order: 2,
              data: { text: 'Foundational Postulates' }
            },
            {
              type: 'list',
              order: 3,
              data: {
                items: [
                  'Postulate 1: The physical state of a system is represented by a state vector or wave function $\\Psi(x, t)$ which contains all accessible physical information.',
                  'Postulate 2: For every physical observable $A$, there corresponds a linear Hermitian operator $\\hat{A}$.',
                  'Postulate 3: The expectation value of an observable represented by $\\hat{A}$ for a normalized state is $\\langle A \\rangle = \\int \\Psi^* \\hat{A} \\Psi dx$.'
                ]
              }
            },
            {
              type: 'header',
              order: 4,
              data: { text: 'The Schrödinger Wave Equation' }
            },
            {
              type: 'equation',
              order: 5,
              data: {
                equation: 'i\\hbar \\frac{\\partial}{\\partial t}\\Psi(\\mathbf{r},t) = \\left[ -\\frac{\\hbar^2}{2m}\\nabla^2 + V(\\mathbf{r},t) \\right]\\Psi(\\mathbf{r},t)',
                displayMode: true
              }
            },
            {
              type: 'header',
              order: 6,
              data: { text: 'Fundamental Constants Table' }
            },
            {
              type: 'table',
              order: 7,
              data: {
                headers: ['Constant', 'Symbol', 'Approximate Value', 'Standard SI Unit'],
                rows: [
                  ['Speed of Light', 'c', '2.998 \\times 10^8', 'm / s'],
                  ['Planck\'s Constant', 'h', '6.626 \\times 10^{-34}', 'J \\cdot s'],
                  ['Reduced Planck\'s Constant', '\\hbar', '1.054 \\times 10^{-34}', 'J \\cdot s'],
                  ['Gravitational Constant', 'G', '6.674 \\times 10^{-11}', 'm^3 \\cdot kg^{-1} \\cdot s^{-2}']
                ]
              }
            },
            {
              type: 'header',
              order: 8,
              data: { text: 'Technical Reference Code' }
            },
            {
              type: 'code',
              order: 9,
              data: {
                code: `import numpy as np\n\ndef calculate_probability_density(wave_function):\n    """\n    Calculates the spatial probability density |\u03a8(x)|^2\n    """\n    density = np.abs(wave_function) ** 2\n    return density\n\n# Sample wave function values\npsi = np.array([0.1 + 0.1j, 0.5 - 0.2j, 0.8 + 0.0j, 0.5 + 0.2j, 0.1 - 0.1j])\nprob_density = calculate_probability_density(psi)\nprint("Probability density values:", prob_density)`,
                language: 'python'
              }
            }
          ]
        },
        {
          title: 'Linear Regression Analysis',
          slug: 'linear-regression-analysis',
          description: 'A study of ordinary least squares parameter estimation, normal equations, and matrix notation.',
          blocks: [
            {
              type: 'header',
              order: 0,
              data: { text: 'Linear Regression and Parameter Optimization' }
            },
            {
              type: 'paragraph',
              order: 1,
              data: { text: 'Linear regression is a statistical approach for modeling the relationship between a scalar response $y$ and one or more explanatory variables denoted as $X$. The linear regression equation is typically written as $y = X\\beta + \\varepsilon$, where $\\beta$ represents parameters to estimate and $\\varepsilon$ represents the random error vector.' }
            },
            {
              type: 'equation',
              order: 2,
              data: {
                equation: '\\hat{\\beta} = (X^T X)^{-1} X^T y',
                displayMode: true
              }
            },
            {
              type: 'header',
              order: 3,
              data: { text: 'Sample Linear Datasets' }
            },
            {
              type: 'table',
              order: 4,
              data: {
                headers: ['Feature X', 'Label Y', 'Prediction f(X)', 'Residual (Y - f(X))'],
                rows: [
                  ['1.0', '2.1', '2.05', '+0.05'],
                  ['2.0', '3.9', '4.10', '-0.20'],
                  ['3.0', '6.1', '6.15', '-0.05'],
                  ['4.0', '8.3', '8.20', '+0.10']
                ]
              }
            }
          ]
        }
      ];
start().catch(e => { console.error('CMS startup failed',e.code || e.name); process.exit(1); });
