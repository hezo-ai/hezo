import { AiProvider } from '@hezo/shared';
import { render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import type { SubscriptionLoginState } from '../src/hooks/use-ai-providers';
import { ApiError } from '../src/lib/api';
import { withI18n } from './helpers/i18n';

// The panel is transport plus a mapping onto `DeviceCodeSteps`; the flow's own
// endpoints are stubbed so the mapping is what these assert.
const startSubscriptionLogin = vi.fn();
const pollSubscriptionLogin = vi.fn();
const submitSubscriptionLoginCode = vi.fn();
const cancelSubscriptionLogin = vi.fn();

vi.mock('../src/hooks/use-ai-providers', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/hooks/use-ai-providers')>()),
	startSubscriptionLogin: (...args: unknown[]) => startSubscriptionLogin(...args),
	pollSubscriptionLogin: (...args: unknown[]) => pollSubscriptionLogin(...args),
	submitSubscriptionLoginCode: (...args: unknown[]) => submitSubscriptionLoginCode(...args),
	cancelSubscriptionLogin: (...args: unknown[]) => cancelSubscriptionLogin(...args),
	invalidateAiProviders: () => {},
}));

const { SubscriptionLoginPanel } = await import('../src/components/subscription-login-panel');

/** Answer the first poll with `state`, then park so the loop stops asking. */
function pollOnce(state: SubscriptionLoginState) {
	pollSubscriptionLogin.mockResolvedValueOnce(state).mockImplementation(
		() =>
			new Promise(() => {
				/* the flow is waiting on the operator, not on the server */
			}),
	);
}

function renderPanel() {
	const onUnavailable = vi.fn();
	const view = render(
		withI18n(
			<SubscriptionLoginPanel
				provider={AiProvider.OpenAI}
				runtime={null}
				onDone={vi.fn()}
				onUnavailable={onUnavailable}
				onCancel={vi.fn()}
			/>,
		),
	);
	return { ...view, onUnavailable };
}

beforeEach(() => {
	vi.clearAllMocks();
	startSubscriptionLogin.mockResolvedValue({ flow_id: 'flow-1' });
	cancelSubscriptionLogin.mockResolvedValue(undefined);
});

test('a code-completion sign-in runs copy, open, then paste back', async () => {
	const user = userEvent.setup();
	pollOnce({
		status: 'awaiting_user',
		completion: 'code',
		url: 'https://auth.openai.com/device',
		user_code: 'HJKD-9QWE',
		expires_at: new Date(Date.now() + 900_000).toISOString(),
	});
	const { getByTestId, findByTestId } = renderPanel();

	expect((await findByTestId('device-code-value')).textContent).toBe('HJKD-9QWE');
	// The countdown lands a tick after the code, so wait for it rather than
	// assuming the same commit carried both.
	expect((await findByTestId('device-code-expiry')).textContent).toContain('15:00');

	await user.click(getByTestId('device-code-copy'));
	await user.click(await findByTestId('device-code-open'));

	// The code OpenAI hands back is a third step, not an input sitting beside
	// the other two with nothing saying when it is its turn.
	await waitFor(() => expect(getByTestId('device-code-step-paste')).toBeTruthy());
	await user.type(getByTestId('device-code-return-input'), 'returned-code');
	await user.click(getByTestId('device-code-return-submit'));

	await waitFor(() =>
		expect(submitSubscriptionLoginCode).toHaveBeenCalledWith('flow-1', 'returned-code'),
	);
});

test('a poll-completion sign-in ends in a wait, with no paste step', async () => {
	const user = userEvent.setup();
	pollOnce({
		status: 'awaiting_user',
		completion: 'none',
		url: 'https://auth.openai.com/device',
		user_code: 'HJKD-9QWE',
		expires_at: new Date(Date.now() + 900_000).toISOString(),
	});
	const { getByTestId, queryByTestId, findByTestId } = renderPanel();

	await user.click(await findByTestId('device-code-copy'));
	await user.click(await findByTestId('device-code-open'));

	await waitFor(() =>
		expect(getByTestId('subscription-login-panel').textContent).toContain(
			'Waiting for you to authorize',
		),
	);
	expect(queryByTestId('device-code-step-paste')).toBeNull();
});

test('a flow with no code leads with the link and never shows a copy step', async () => {
	pollOnce({
		status: 'awaiting_user',
		completion: 'none',
		url: 'https://auth.openai.com/device?code=abc',
		user_code: null,
		expires_at: new Date(Date.now() + 900_000).toISOString(),
	});
	const { queryByTestId, findByTestId } = renderPanel();

	expect((await findByTestId('device-code-open')).getAttribute('href')).toBe(
		'https://auth.openai.com/device?code=abc',
	);
	expect(queryByTestId('device-code-step-copy')).toBeNull();
});

test('a failed flow offers both a retry and the manual-paste fallback', async () => {
	const user = userEvent.setup();
	pollOnce({
		status: 'failed',
		error: 'claude exited before a credential was issued',
		code: 'exited_without_credential',
	});
	const { getByTestId, getByText, findByText, onUnavailable } = renderPanel();

	// The operator reads the catalog's sentence, not the server's English.
	await findByText(/The sign-in ended before/);
	await user.click(getByTestId('device-code-retry'));
	// The retry starts a second flow rather than leaving the operator on a dead
	// panel whose only way forward was pasting a credential by hand.
	await waitFor(() => expect(startSubscriptionLogin).toHaveBeenCalledTimes(2));

	await user.click(getByText('Paste credential manually'));
	expect(onUnavailable).toHaveBeenCalled();
});

test('a sign-in the CLI cannot drive falls back to manual paste without a message', async () => {
	startSubscriptionLogin.mockRejectedValue(new Error('no guided sign-in for this CLI'));
	const { onUnavailable } = renderPanel();

	await waitFor(() => expect(onUnavailable).toHaveBeenCalled());
});

test('a code the server refuses is reported, not swallowed', async () => {
	const user = userEvent.setup();
	pollOnce({
		status: 'awaiting_user',
		completion: 'code',
		url: 'https://auth.openai.com/device',
		user_code: 'HJKD-9QWE',
		expires_at: new Date(Date.now() + 900_000).toISOString(),
	});
	submitSubscriptionLoginCode.mockRejectedValue(new Error('Sign-in session is not waiting'));
	const { getByTestId, findByTestId, findByText } = renderPanel();

	await user.click(await findByTestId('device-code-copy'));
	await user.click(await findByTestId('device-code-open'));
	await waitFor(() => expect(getByTestId('device-code-step-paste')).toBeTruthy());
	await user.type(getByTestId('device-code-return-input'), 'returned-code');
	await user.click(getByTestId('device-code-return-submit'));

	// Without this the rejection is an unhandled promise and the operator is
	// left pressing a button that reports nothing either way.
	await findByText('Hezo could not send that code. Start the sign-in again.');
	expect(getByTestId('device-code-retry')).toBeTruthy();
});

/**
 * A sign-in runs for minutes at a request every second and a half, so one
 * request that never reached Hezo (a phone changing networks, a proxy
 * restarting) must not end a sign-in the server is still holding.
 */
test('a request that got no answer does not end the sign-in', async () => {
	pollSubscriptionLogin
		.mockRejectedValueOnce(new TypeError('Failed to fetch'))
		.mockResolvedValueOnce({
			status: 'awaiting_user',
			completion: 'none',
			url: 'https://auth.openai.com/codex/device',
			user_code: 'R314-OEASM',
			expires_at: new Date(Date.now() + 900_000).toISOString(),
		})
		.mockImplementation(() => new Promise(() => {}));
	const { findByTestId, queryByText } = renderPanel();

	expect((await findByTestId('device-code-value', {}, { timeout: 5_000 })).textContent).toBe(
		'R314-OEASM',
	);
	expect(queryByText('Hezo lost contact with the sign-in. Start it again.')).toBeNull();
});

test('a sign-in the server no longer holds ends at once', async () => {
	pollSubscriptionLogin.mockRejectedValue(
		new ApiError('NOT_FOUND', 'Sign-in session not found', 404),
	);
	const { findByText } = renderPanel();

	await findByText('Hezo lost contact with the sign-in. Start it again.');
	expect(pollSubscriptionLogin).toHaveBeenCalledTimes(1);
});

test('retrying releases the flow the server is still holding', async () => {
	const user = userEvent.setup();
	pollOnce({ status: 'failed', error: 'fetch failed', code: 'poll_failed' });
	const { getByTestId, findByText } = renderPanel();

	await findByText('Hezo lost contact with the sign-in. Start it again.');
	await user.click(getByTestId('device-code-retry'));

	// A poll that failed on the client leaves the flow alive server-side; without
	// this it holds its container until the flow's own expiry.
	await waitFor(() => expect(cancelSubscriptionLogin).toHaveBeenCalledWith('flow-1'));
});

test('an internal failure keeps the server diagnostic under the translated lead', async () => {
	pollOnce({
		status: 'failed',
		error: 'could not start claude: exec format error',
		code: 'internal',
	});
	const { findByText, getByText } = renderPanel();

	// The only code whose server message is a diagnostic rather than a sentence,
	// so replacing it with the catalog's lead would throw away what went wrong.
	await findByText('The sign-in could not be completed.');
	expect(getByText('could not start claude: exec format error')).toBeTruthy();
});
