import type { ProfileCardData } from '../../lib/api';

const CODING = ['leetcode', 'codeforces', 'codechef', 'gfg', 'hackerrank', 'kaggle'];

/** What a recruiter looks for, as a checklist. Weighted so the important gaps move the bar most. */
export function completeness(card: ProfileCardData, hasResume: boolean) {
  const has = (p: string) => card.links.some(l => l.platform === p && l.url && !l.hidden);
  const items = [
    { done: !!card.name.trim() && !!card.headline.trim(), weight: 15, tip: 'Add a headline: role, focus, years' },
    { done: card.experience.some(x => x.company && x.role), weight: 15, tip: 'Add your current job (Fill with AI reads it from your resume)' },
    { done: has('linkedin'), weight: 10, tip: 'Add your LinkedIn' },
    { done: has('github') || has('portfolio'), weight: 10, tip: 'Add GitHub or a portfolio' },
    { done: !!card.photoUrl || !!card.photo, weight: 10, tip: 'Add a photo' },
    { done: card.bio.trim().length >= 40, weight: 10, tip: 'Write a two-sentence bio' },
    { done: card.projects.length > 0, weight: 10, tip: 'Add a project with a link' },
    { done: card.status === 'closed' || (!!card.status && !!card.jobPrefs.notice), weight: 5, tip: 'Say whether you’re open to work, and your notice period' },
    { done: card.links.some(l => CODING.includes(l.platform) && l.url && !l.hidden), weight: 5, tip: 'Add a coding profile (LeetCode shows live stats)' },
    { done: card.skills.length >= 3, weight: 5, tip: 'Add at least three skills' },
    { done: hasResume && card.showResume, weight: 5, tip: hasResume ? 'Show the resume download button' : 'Upload a resume in Settings' },
  ];
  const score = items.reduce((a, i) => a + (i.done ? i.weight : 0), 0);
  return { score, todo: items.filter(i => !i.done).sort((a, b) => b.weight - a.weight) };
}

export default function CompletenessMeter({ card, hasResume }: { card: ProfileCardData; hasResume: boolean }) {
  const { score, todo } = completeness(card, hasResume);
  return (
    <div className="pc-meter">
      <div className="pc-meter-head">
        <span>Card strength</span>
        <b>{score}%</b>
      </div>
      <div className="pc-meter-track" role="progressbar" aria-valuenow={score} aria-valuemin={0} aria-valuemax={100} aria-label="Card strength">
        <span style={{ width: `${score}%` }} />
      </div>
      {todo.length > 0 ? (
        <ul className="pc-meter-todo">
          {todo.slice(0, 3).map(t => <li key={t.tip}><i className="ti ti-circle-plus" />{t.tip}</li>)}
        </ul>
      ) : <div className="pc-hint ok">Everything a recruiter looks for is there.</div>}
    </div>
  );
}
