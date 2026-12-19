// Spec 2026-12-08-requirements-watcher: while a Ticket notice waits, a shell command that pushes or deploys asks first.
import { describe, expect, test } from 'vitest'
import { pushesOrDeploys } from '../src/runtime/shipsOut.js'

describe('pushesOrDeploys', () => {
  test.each([
    'git push origin main',
    'git -C app push --force',
    'cd app && git push',
    'npm publish',
    'pnpm run deploy',
    'yarn deploy:prod',
    'npm run deploy -- --prod',
    'vercel --prod',
    'netlify deploy --prod',
    'fly deploy',
    'firebase deploy',
    'kubectl apply -f k8s/',
    'helm upgrade app ./chart',
    'terraform apply -auto-approve',
    'docker push me/app:1',
    'gh release create v1',
    'gh workflow run deploy.yml',
    'gh pr merge 4',
    'wrangler deploy',
  ])('%s pushes or deploys', (c) => expect(pushesOrDeploys(c)).toBe(true))

  test.each(['git status', 'git commit -m "push the button"', 'npm test', 'echo deploy', 'cat deploy.md', 'git log --oneline', 'kubectl get pods', 'npm run build'])(
    '%s does not',
    (c) => expect(pushesOrDeploys(c)).toBe(false),
  )
})
