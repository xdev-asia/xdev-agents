import { appName, variables } from './names';

const cli = `"$${variables.cliPath}"`;
const settings = `"$${variables.claudeSettings}"`;

/** What the sign-in terminal of a Claude account runs outside Windows: sign in, check it, then open Claude Code with that account. */
export const claudeLoginScript = `
printf '%s\\n' 'Open the login URL printed below in your browser. Return to this terminal and paste the code if prompted.'
${cli} auth login --claudeai
login_status=$?
if [ "$login_status" -eq 0 ]; then
  if ${cli} auth status --text >/dev/null 2>&1; then
    printf '%s\\n' 'Signed in. Opening Claude Code with this ${appName} account.'
    if [ -n ${settings} ]; then
      exec ${cli} --settings ${settings}
    fi
    exec ${cli}
  fi
  printf '%s\\n' 'Claude Code did not confirm sign-in for this account.'
else
  printf '\\nClaude Code sign-in exited with status %s. See the error above.\\n' "$login_status"
fi
printf '%s\\n' 'Retry with: ${cli} auth login --claudeai' 'Check status with: ${cli} auth status --text'
exec /bin/sh -i
`;
