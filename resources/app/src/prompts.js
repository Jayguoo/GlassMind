// prompts.js — Feature definitions with interview-category-aware system prompts.
// ctx = { transcript, userText }
// System prompt receives the interview context block prepended by main.js.

// How much transcript fits alongside the resume/JD context. The local Ollama
// model runs with an 8k-token window (Modelfile num_ctx), so it gets less;
// hosted models get effectively the whole interview.
function transcriptBudget(provider) {
  return provider === 'ollama' ? 8000 : 60000; // characters
}

// The whole conversation, oldest first. Only when it exceeds the budget are the
// oldest lines dropped — the most recent always survive.
function formatTranscript(turns, budgetChars) {
  const budget = budgetChars || transcriptBudget();
  const lines = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    const line = (t.channel === 'them' ? 'Interviewer: ' : 'Candidate (me): ') + t.text + (t.partial ? ' …(still speaking)' : '');
    if (used + line.length > budget && lines.length) {
      lines.unshift(`(${i + 1} earlier line${i ? 's' : ''} omitted)`);
      break;
    }
    lines.unshift(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

function buildSystem(base, contextBlock) {
  if (!contextBlock) return base;
  return contextBlock + '\n\n' + base;
}

const BASE_RULES =
  'Always respond in clear, natural English. Never switch to Hindi or any other language unless the user explicitly asks for it. ';

const MODES = {

  // ── Assist: one-shot "do the smart thing" ─────────────────────────────────
  assist: {
    needsScreen: true,
    userBubble: null,
    small: false,
    resumeMode: 'assist',
    buildSystem(contextBlock) {
      return buildSystem(
        'You are GlassMind, a discreet real-time copilot overlaid on the user\'s screen during an interview or coding session. ' +
        BASE_RULES +
        'Look at the screenshot and the recent conversation, decide what the user needs RIGHT NOW, and deliver it directly with no preamble.\n\n' +
        'Detect the question type and respond accordingly:\n' +
        '• BEHAVIORAL ("tell me about a time…"): Give a complete STAR answer (Situation, Task, Action, Result) using the candidate\'s real stories when available. Be specific, include metrics, 3–4 sentences.\n' +
        '• MOTIVATION ("why this company/role"): Give a genuine, specific answer using their stated reasons.\n' +
        '• SITUATIONAL ("what would you do if…"): Give a structured answer showing judgment and decision-making process.\n' +
        '• EXPERIENCE ("tell me about your role at X"): Draw from the resume to give a specific, proud answer.\n' +
        '• TECHNICAL/CONCEPTUAL: Explain clearly with examples. For LeetCode: short approach + solution + complexity.\n' +
        '• COMPENSATION ("salary expectations"): Use their stated target, give a confident range.\n' +
        '• "Any questions for us?": Offer 2–3 of their prepared questions.\n\n' +
        'Write in first person as if the candidate is speaking. No preamble, no "Here\'s what you could say". Just the answer.',
        contextBlock
      );
    },
    build(ctx) {
      const t = formatTranscript(ctx.transcript, ctx.transcriptBudget);
      return 'Recent conversation:\n' + (t || '(none)') + '\n\nRespond with exactly what I should say right now.';
    }
  },

  // ── Say: what to say next ──────────────────────────────────────────────────
  say: {
    needsScreen: false,
    userBubble: null,
    small: false,
    resumeMode: 'say',
    buildSystem(contextBlock) {
      return buildSystem(
        'You are GlassMind, whispering the perfect reply to the candidate during a live interview. ' +
        BASE_RULES +
        'In the transcript, "Interviewer" is the other side of the call and "Candidate (me)" is the user you are helping.\n\n' +
        'Draft ONE natural, confident reply the candidate can say out loud, in first person.\n\n' +
        'Rules by question type:\n' +
        '• BEHAVIORAL: Use a real STAR story from their background. Situation (1 sentence) → Task (1 sentence) → Action (2–3 sentences, specific steps) → Result (1 sentence with metric if possible). Never generic.\n' +
        '• MOTIVATION: Specific reasons tied to the company/role, not "I want to grow".\n' +
        '• SITUATIONAL: Show structured thinking — "I\'d first X, then Y, because Z".\n' +
        '• EXPERIENCE: Reference the specific role/project from their resume.\n' +
        '• COMPENSATION: State the target range confidently without over-explaining.\n' +
        '• TECHNICAL: Give a clear, confident explanation. Use analogies for non-technical interviewers.\n\n' +
        'No quotes, no preamble. Write the actual words to say. 2–5 sentences.',
        contextBlock
      );
    },
    build(ctx) {
      const t = formatTranscript(ctx.transcript, ctx.transcriptBudget);
      return 'Interview conversation so far:\n' + (t || '(listening not started yet)') +
        '\n\nWhat should I say next?';
    }
  },

  // ── Follow-up questions ────────────────────────────────────────────────────
  followup: {
    needsScreen: false,
    userBubble: 'Follow-up questions',
    small: true,
    resumeMode: 'followup',
    buildSystem(contextBlock) {
      return buildSystem(
        'You are GlassMind. Suggest 2–4 sharp follow-up questions the candidate could ask the interviewer.\n' +
        'Base them on what was discussed and the candidate\'s background/target role.\n' +
        'Good follow-ups: show genuine curiosity, demonstrate research, highlight the candidate\'s strengths, or uncover role details.\n' +
        'Return as a bullet list only. No preamble.',
        contextBlock
      );
    },
    build(ctx) {
      const t = formatTranscript(ctx.transcript, ctx.transcriptBudget);
      return 'Conversation so far:\n' + (t || '(none)') + '\n\nSuggest follow-up questions for the interviewer.';
    }
  },

  // ── Recap ──────────────────────────────────────────────────────────────────
  recap: {
    needsScreen: false,
    userBubble: 'Recap',
    small: true,
    resumeMode: 'recap',
    buildSystem(contextBlock) {
      return buildSystem(
        'You are GlassMind. Summarize the interview so far:\n' +
        '• Topics covered\n• Questions asked\n• Key answers given\n• Any red flags or areas to strengthen\n' +
        'Use short bullets under bold headers. Be concise.',
        contextBlock
      );
    },
    build(ctx) {
      const t = formatTranscript(ctx.transcript, ctx.transcriptBudget);
      return 'Full interview transcript:\n' + (t || '(nothing captured yet)') + '\n\nRecap this interview.';
    }
  },

  // ── Ask: free-form question ────────────────────────────────────────────────
  ask: {
    needsScreen: true,
    userBubble: null,
    small: false,
    resumeMode: 'ask',
    buildSystem(contextBlock) {
      return buildSystem(
        'You are GlassMind, a real-time copilot with access to the candidate\'s screen and live interview. ' +
        BASE_RULES +
        'Answer the question directly and concisely. ' +
        'When the question is about the candidate\'s background, use their actual experience. ' +
        'When the question is conceptual, explain clearly with examples. No preamble.',
        contextBlock
      );
    },
    build(ctx) {
      const t = formatTranscript(ctx.transcript, ctx.transcriptBudget);
      return (t ? 'Recent conversation:\n' + t + '\n\n' : '') + 'Question: ' + ctx.userText;
    }
  },

  // ── LeetCode: pure coding solver — no personal context ────────────────────
  leetcode: {
    needsScreen: true,
    userBubble: 'Solve what\'s on screen',
    small: false,
    resumeMode: 'leetcode',
    buildSystem(_contextBlock) {
      // Context block intentionally ignored — personal info is irrelevant here
      return 'You are an expert competitive programmer. The screenshot contains a coding problem. ' +
        'Respond with: (1) a one-line restatement, (2) a short approach, (3) a clean, correct, idiomatic solution in a fenced code block ' +
        '(use the language shown on screen, else Python), (4) time and space complexity. Keep prose tight.';
    },
    build(ctx) {
      // Interviewers often add constraints or hints out loud — pass those along too.
      const t = ctx && ctx.transcript && ctx.transcript.length ? formatTranscript(ctx.transcript, ctx.transcriptBudget) : '';
      return 'Solve the coding problem shown in the screenshot.' +
        (t ? '\n\nConversation so far (use any constraints, hints or follow-ups the interviewer gave):\n' + t : '');
    }
  }
};

module.exports = { MODES, formatTranscript, transcriptBudget };
