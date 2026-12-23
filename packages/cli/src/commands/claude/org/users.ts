/**
 * `vat claude org users` — manage organization users via Admin API.
 */
import { apiIdSegment } from '@vibe-agent-toolkit/claude-marketplace';
import { Command } from 'commander';

import { endWithRefusal, NOTHING_FINISHED } from '../../../utils/document-writer.js';

import { addPaginationOptions, buildPaginationParams, executeOrgCommand } from './helpers.js';
import { NOT_IMPLEMENTED_MESSAGE } from './stubs.js';

interface OrgUser {
  id: string;
  type: string;
  email: string;
  name: string;
  role: string;
  added_at: string;
}

interface UsersListResponse {
  data: OrgUser[];
  has_more: boolean;
  first_id: string | null;
  last_id: string | null;
}

export function createOrgUsersCommand(): Command {
  const command = new Command('users');

  command
    .description('Manage organization users')
    .helpCommand(false);

  // list
  const listCmd = new Command('list');
  addPaginationOptions(listCmd.description('List organization users'))
    .action(async (options: { limit?: string; afterId?: string; debug?: boolean }) => {
      await executeOrgCommand('claude org users list', options.debug, async ({ client }) => {
        const params = buildPaginationParams(options);
        const resp = await client.get<UsersListResponse>('/v1/organizations/users', params);
        return {
          has_more: resp.has_more,
          data: resp.data.map((u) => ({
            id: u.id, type: u.type, email: u.email, name: u.name, role: u.role, added_at: u.added_at,
          })),
        };
      });
    })
    .addHelpText('after', `
Description:
  Lists users in the organization. Supports pagination.

Example:
  $ vat claude org users list --limit 50
`);

  // get
  const getCmd = new Command('get');
  getCmd
    .description('Get a single user by ID')
    .argument('<user-id>', 'User ID')
    .option('--debug', 'Enable debug logging')
    .action(async (userId: string, options: { debug?: boolean }) => {
      await executeOrgCommand('claude org users get', options.debug, ({ client }) => {
        // The id is opaque and comes straight from argv. Encoded, not spliced: one
        // carrying a `/` would otherwise address a different resource entirely.
        return client.get<OrgUser>(`/v1/organizations/users/${apiIdSegment(userId)}`);
      });
    })
    .addHelpText('after', `
Example:
  $ vat claude org users get user_abc123
`);

  // update (stub)
  const updateCmd = new Command('update');
  updateCmd
    .description('Update a user role (not yet implemented)')
    .argument('<user-id>', 'User ID')
    .requiredOption('--role <role>', 'New role (user, developer, admin)')
    .action(() => {
      endWithRefusal('claude org users update', 'NOT_IMPLEMENTED', NOT_IMPLEMENTED_MESSAGE, 'yaml', { strict: false }, NOTHING_FINISHED);
    });

  // remove (stub)
  const removeCmd = new Command('remove');
  removeCmd
    .description('Remove a user from the organization (not yet implemented)')
    .argument('<user-id>', 'User ID')
    .action(() => {
      endWithRefusal('claude org users remove', 'NOT_IMPLEMENTED', NOT_IMPLEMENTED_MESSAGE, 'yaml', { strict: false }, NOTHING_FINISHED);
    });

  command.addCommand(listCmd);
  command.addCommand(getCmd);
  command.addCommand(updateCmd);
  command.addCommand(removeCmd);

  return command;
}
