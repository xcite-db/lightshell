// Forms for the settings people change most. A form is another way to write the file: what is chosen
// in it changes that one value in the text, and everything it does not know of stays as it is.

import type { CpItem } from '../../server/src/protocol.ts';

export interface Field {
  path: string[];
  label: string;
  /** What it does, when the label does not say it. */
  help?: string;
  kind: 'yes' | 'number' | 'text' | 'lines' | 'choice';
  options?: [string, string][];
}
const f = (path: string, label: string, kind: Field['kind'], help?: string, options?: Field['options']): Field => ({ path: path.split('.'), label, kind, help, options });
const ALLOW: Field['options'] = [
  ['allow', 'allowed'],
  ['deny', 'refused'],
];

const FORMS: Record<string, Field[]> = {
  'setting/cors': [
    f('allowed_origins', 'Websites that may use this backend', 'lines', 'One address on each line, such as https://example.com'),
    f('cors_mode', 'Other websites', 'choice', undefined, [
      ['allowlist_required', 'are refused'],
      ['wildcard', 'may use it without signing in'],
    ]),
    f('localhost_grace', 'Let apps on localhost in', 'yes'),
    f('allow_console_origins', 'Keep addresses that were added on the server', 'yes', 'When off, a deploy takes away all that are not listed here.'),
    f('allowed_methods', 'Methods', 'lines'),
    f('allowed_headers', 'Headers', 'lines'),
    f('max_age', 'Seconds a browser may remember this', 'number'),
  ],
  'setting/app_auth': [
    f('registration_enabled', 'People can sign up by themselves', 'yes'),
    f('require_email_verification', 'They confirm their email address first', 'yes'),
    f('require_phone_verification', 'They confirm a phone number, if they give one', 'yes'),
    f('signup_protection', 'Against robots that sign up', 'choice', undefined, [
      ['none', 'nothing'],
      ['challenge_observe', 'a hidden puzzle, only noted when it fails'],
      ['challenge', 'a hidden puzzle'],
      ['captcha', 'a captcha, which needs a plugin'],
    ]),
    f('default_groups', 'Groups that new people are in', 'lines'),
    f('min_password_length', 'Shortest password', 'number'),
    f('max_login_attempts', 'Wrong passwords before a pause', 'number'),
    f('lockout_duration_seconds', 'Length of that pause, in seconds', 'number'),
    f('access_token_expiry_seconds', 'Seconds a sign-in is good for before it is renewed', 'number'),
    f('refresh_token_expiry_seconds', 'Seconds until one has to sign in again', 'number'),
  ],
  'setting/email_provider': [
    f('delivery_mode', 'Send mail', 'choice', 'The password or key is set under Secrets, never here.', [
      ['none', 'not at all'],
      ['api', 'through a mail service'],
      ['smtp', 'through an SMTP server'],
    ]),
    f('provider', 'Mail service', 'text', 'Such as brevo, sendgrid, mailgun, postmark, resend, mailjet or sparkpost'),
    f('from_email', 'From address', 'text'),
    f('from_name', 'From name', 'text'),
    f('app_name', 'Name of the app in mails', 'text'),
    f('base_url', 'Address of the app, for links in mails', 'text'),
    f('verify_path', 'Page that confirms an address', 'text'),
    f('reset_path', 'Page that sets a new password', 'text'),
    f('smtp.host', 'SMTP server', 'text'),
    f('smtp.port', 'SMTP port', 'number'),
    f('smtp.username', 'SMTP user', 'text'),
  ],
  'setting/rate_limits': [f('read_rpm', 'Reads a minute', 'number'), f('write_rpm', 'Writes a minute', 'number')],
  'setting/log_config': [
    f('enabled', 'Keep a log', 'yes'),
    f('min_level', 'From', 'choice', undefined, [
      ['debug', 'everything'],
      ['info', 'ordinary messages up'],
      ['warn', 'warnings up'],
      ['error', 'errors only'],
    ]),
    f('retention_days', 'Days it is kept', 'number'),
    f('max_entries', 'Most entries', 'number'),
  ],
  'setting/search': [
    f('search_enabled', 'Search by words', 'yes'),
    f('vector_search_enabled', 'Search by meaning', 'yes'),
    f('embedding_provider', 'Who computes the meaning', 'text'),
    f('embedding_model', 'With which model', 'text'),
    f('llm_provider', 'Who writes answers', 'text'),
    f('llm_model', 'With which model', 'text'),
  ],
  'security/security': [
    f('app_user_default_effect', 'What no rule speaks of is, for signed-in people,', 'choice', undefined, ALLOW),
    f('default_effect', 'and for everybody else', 'choice', undefined, ALLOW),
    f('developer_bypass', 'The project’s own secret keys pass all rules', 'yes'),
  ],
  'security/isolation': [
    f('enabled', 'Everybody has a private space', 'yes'),
    f('namespace_pattern', 'Where it is', 'text', '${user.id} stands for the person’s id'),
    f('enforce_user_spaces', 'People reach nothing outside it', 'yes'),
    f('shared_read_paths', 'What all may read', 'lines'),
    f('shared_write_paths', 'What all may change', 'lines'),
    f('shared_write_groups', 'Groups that may change it', 'lines'),
  ],
};
const BY_AREA: Partial<Record<CpItem['area'], Field[]>> = {
  function: [
    f('description', 'What it does', 'text'),
    f('identity_mode', 'It works with the rights of', 'choice', undefined, [
      ['as_caller', 'whoever calls it'],
      ['as_app', 'the app itself'],
      ['as_role', 'a role'],
      ['as_sealed_uid', 'one fixed person'],
    ]),
    f('limits.wall_ms', 'Milliseconds it may take', 'number'),
    f('limits.mem_mb', 'Megabytes it may use', 'number'),
    f('egress_allowlist', 'Hosts on the internet it may reach', 'lines'),
    f('api_allowlist', 'Requests it may make to this backend', 'lines'),
  ],
  agent: [f('description', 'What it does', 'text'), f('model', 'Model', 'text')],
  plugin: [f('enabled', 'Installed', 'yes')],
  binding: [f('plugin_id', 'Plugin', 'text'), f('model', 'Model', 'text')],
  policy: [
    f('description', 'What it is for', 'text'),
    f('effect', 'What it speaks of is', 'choice', undefined, ALLOW),
    f('actions', 'Doing what', 'lines', 'read, write, delete, list, unquery'),
    f('priority', 'Priority', 'number', 'Of two rules about the same thing, the higher one counts.'),
  ],
  trigger: [f('enabled', 'Switched on', 'yes')],
};

export const formOf = (i: Pick<CpItem, 'id' | 'area'>): Field[] | undefined => FORMS[i.id] ?? BY_AREA[i.area];
