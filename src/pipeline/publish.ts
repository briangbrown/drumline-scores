import { execFileSync } from 'node:child_process'
import { formatCommitText } from './commitMessage'
import type { Publisher } from './sync'

// ---------------------------------------------------------------------------
// Git publisher
//
// main is protected, so each publish goes through a PR that is squash-merged
// immediately with PIPELINE_PAT. Commands run via execFileSync with argument
// arrays, so text from recaps never reaches a shell.
// ---------------------------------------------------------------------------

const DATA_PATHS = ['public/data', 'data/scores'] as const

function git(args: Array<string>): string {
  return execFileSync('git', args, { encoding: 'utf-8' }).trim()
}

function gh(args: Array<string>): string {
  return execFileSync('gh', args, { encoding: 'utf-8' }).trim()
}

function timestamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
}

function createGitPublisher(options: { now: () => Date; log: (message: string) => void }): Publisher {
  return {
    async publish(changes) {
      git(['add', '-A', ...DATA_PATHS])
      const staged = git(['diff', '--cached', '--name-only'])
      if (!staged) {
        options.log('Nothing to publish (working tree matches main)')
        return
      }

      const { title, body } = formatCommitText(changes)
      const branch = `chore/score-sync-${timestamp(options.now())}`

      git(['checkout', '-b', branch])
      try {
        git(['-c', 'user.name=score-pipeline[bot]', '-c', 'user.email=score-pipeline[bot]@users.noreply.github.com',
          'commit', '-m', title, '-m', body])
        git(['push', '-u', 'origin', branch])
        const prUrl = gh(['pr', 'create', '--base', 'main', '--head', branch, '--title', title, '--body', body])
        gh(['pr', 'merge', prUrl, '--squash', '--delete-branch'])
        options.log(`Published: ${prUrl}`)
      } finally {
        // Return to an up-to-date main whether or not the merge worked. On
        // failure the commit stays on the branch and the files are restored
        // from main, so the next pass sees the change again and retries.
        git(['checkout', '-f', 'main'])
        git(['pull', '--ff-only', 'origin', 'main'])
      }
    },
  }
}

/** Prints what would be published instead of touching git. */
function createDryRunPublisher(log: (message: string) => void): Publisher {
  return {
    async publish(changes) {
      const { title, body } = formatCommitText(changes)
      log(`[dry run] Would publish PR "${title}"\n${body}`)
    },
  }
}

export { createGitPublisher, createDryRunPublisher }
