import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { boardUrl, loadState, taskCardTestId } from './state.ts'
import {
  adapterState,
  api,
  callMcpTool,
  cancelActiveRuns,
  createTask,
  dragToColumn,
  listRuns,
  listTasks,
  mcpText,
  restartBoard,
  setAgentState,
  setChangesDetected,
  type ApiRun,
  type ApiTask
} from './helpers.ts'

/**
 * Acceptance scenarios S1-S14 from the plan, driven through the browser.
 *
 * The suite talks to the real board server (fake Orca adapter) and to the real
 * MCP server over stdio, so the agent path is the production path. Scenarios
 * that are not observable in a browser (the non-loopback bind refusal) stay in
 * the node harness (`node scripts/verify.ts`); see acceptance/WEB/README.md
 * for the full mapping.
 */

const state = loadState()

/** Waits until the task has an active run and returns it. */
async function waitForRun(
  request: APIRequestContext,
  task: ApiTask,
  timeoutMs = 30_000
): Promise<ApiRun> {
  const deadline = Date.now() + timeoutMs
  let last: ApiRun | undefined
  while (Date.now() < deadline) {
    const runs = await listRuns(request, state)
    last = runs.find((run) => run.taskId === task.id)
    if (last && ['running', 'blocked', 'completed'].includes(last.state)) return last
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`no run for ${task.key} (last state: ${last?.state ?? 'none'})`)
}

/** Creates a card through the real MCP server and returns the parsed task. */
async function createTaskViaMcp(title: string): Promise<ApiTask> {
  const result = await callMcpTool(state, 'board_create_task', {
    title,
    cwd: state.project.repoPath
  })
  expect(result.isError).toBeFalsy()
  return JSON.parse(mcpText(result)) as ApiTask
}

test.describe('acceptance boundaries', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(boardUrl(state))
    await expect(page.getByRole('heading', { name: 'Orca Board' })).toBeVisible()
  })

  test('S1 an agent card shows up in the UI within 1s and carries a KEY id', async ({ page }) => {
    const title = `S1 agent card ${Date.now()}`
    const task = await createTaskViaMcp(title)

    expect(task.key).toMatch(/^DEMO-\d+$/)
    // Acceptance: the card must be visible within one second, in any tab.
    await expect(page.getByTestId(`task-card-${task.key}`)).toBeVisible({ timeout: 1_000 })
    await expect(page.getByTestId(`task-card-${task.key}`)).toContainText(title)
  })

  test('S2 a human move reaches a second tab within 1s', async ({ page, context }) => {
    const task = await createTask(
      { fetch: page.request.fetch.bind(page.request) } as unknown as APIRequestContext,
      state,
      state.project.key,
      `S2 two tabs ${Date.now()}`,
      'backlog'
    )
    const second = await context.newPage()
    await second.goto(boardUrl(state))
    await expect(second.getByRole('heading', { name: 'Orca Board' })).toBeVisible()

    await page.reload()
    const card = page.getByTestId(taskCardTestId(task))
    await expect(card).toBeVisible()
    await dragToColumn(page, card, page.getByTestId('column-todo'))

    // Acceptance: the second tab follows the move within one second.
    await expect(second.getByTestId('column-todo').getByTestId(taskCardTestId(task))).toBeVisible({
      timeout: 1_000
    })
    await second.close()
  })

  test('S3 moving a card to doing dispatches a worktree and an agent', async ({
    page,
    request
  }) => {
    await cancelActiveRuns(request, state, state.project.key)
    const task = await createTask(request, state, state.project.key, `S3 dispatch ${Date.now()}`)
    await page.reload()

    const card = page.getByTestId(taskCardTestId(task))
    await expect(card).toBeVisible()
    await dragToColumn(page, card, page.getByTestId('column-doing'))

    // Acceptance: worktree + agent within 30 s.
    const run = await waitForRun(request, task, 30_000)
    expect(run.state).toBe('running')
    expect(run.workspaceId).toBeTruthy()
    expect(run.worktreePath).toBeTruthy()
    await expect(card.locator('.run-pill')).toContainText('running', { timeout: 10_000 })
  })

  test('S4 the agent callback finishes the run and moves the card to review', async ({
    page,
    request
  }) => {
    await cancelActiveRuns(request, state, state.project.key)
    const task = await createTaskViaMcp(`S4 callback ${Date.now()}`)
    await page.reload()

    await api(request, state, 'POST', `/api/tasks/${task.key}/move`, { status: 'doing' })
    await waitForRun(request, task, 30_000)

    const comment = await callMcpTool(state, 'board_comment', {
      id: task.key,
      body: 'S4: implemented and verified'
    })
    expect(comment.isError).toBeFalsy()
    const moved = await callMcpTool(state, 'board_move_task', { id: task.key, status: 'review' })
    expect(moved.isError).toBeFalsy()

    // Acceptance: the card reaches review, the run is closed by the agent.
    await expect(
      page.getByTestId('column-review').getByTestId(`task-card-${task.key}`)
    ).toBeVisible({ timeout: 10_000 })
    const runs = await listRuns(request, state, state.project.key)
    const run = runs.find((item) => item.taskId === task.id)
    expect(run?.state).toBe('completed')
    expect(run?.resultSource).toBe('agent')
  })

  test('S5 the poller fallback moves the card to review and marks it unverified', async ({
    page,
    request
  }) => {
    await cancelActiveRuns(request, state, state.project.key)
    await setChangesDetected(state, true)
    const task = await createTask(request, state, state.project.key, `S5 poll ${Date.now()}`)
    await page.reload()

    const card = page.getByTestId(taskCardTestId(task))
    await dragToColumn(page, card, page.getByTestId('column-doing'))
    const run = await waitForRun(request, task, 30_000)
    expect(run.workspaceId).toBeTruthy()

    // The agent finishes without calling back: the poller has to reconcile it.
    await setAgentState(state, run.workspaceId!, 'done')

    // Acceptance: at most two poll cycles later the card is in review and
    // marked as unverified.
    await expect(
      page.getByTestId('column-review').getByTestId(`task-card-${task.key}`)
    ).toBeVisible({ timeout: 20_000 })
    await expect(card.locator('.badge-warn')).toContainText('unverified', { timeout: 10_000 })
    const runs = await listRuns(request, state, state.project.key)
    expect(runs.find((item) => item.taskId === task.id)?.resultSource).toBe('poll')
  })

  test('S6 a blocked agent raises attention and keeps polling', async ({ page, request }) => {
    await cancelActiveRuns(request, state, state.project.key)
    await setChangesDetected(state, true)
    const task = await createTask(request, state, state.project.key, `S6 blocked ${Date.now()}`)
    await page.reload()

    const card = page.getByTestId(taskCardTestId(task))
    await dragToColumn(page, card, page.getByTestId('column-doing'))
    const run = await waitForRun(request, task, 30_000)
    await setAgentState(state, run.workspaceId!, 'blocked')

    // Acceptance: attention is raised and the run keeps polling.
    await expect(card.locator('.badge-danger')).toContainText('attention', { timeout: 15_000 })
    const runs = await listRuns(request, state, state.project.key)
    const blocked = runs.find((item) => item.taskId === task.id)
    expect(blocked?.state).toBe('blocked')
    expect(blocked?.nextPollAt).toBeGreaterThan(Date.now())
  })

  test('S7 an agent that finishes without changes keeps the card in doing', async ({
    page,
    request
  }) => {
    await cancelActiveRuns(request, state, state.project.key)
    await setChangesDetected(state, false)
    const task = await createTask(request, state, state.project.key, `S7 no changes ${Date.now()}`)
    await page.reload()

    const card = page.getByTestId(taskCardTestId(task))
    await dragToColumn(page, card, page.getByTestId('column-doing'))
    const run = await waitForRun(request, task, 30_000)
    await setAgentState(state, run.workspaceId!, 'done')

    // Acceptance: the card stays in doing and asks a human to look at it.
    await expect(card.locator('.badge-danger')).toContainText('attention', { timeout: 15_000 })
    await expect(
      page.getByTestId('column-doing').getByTestId(`task-card-${task.key}`)
    ).toBeVisible()
    await expect(
      page.getByTestId('column-review').getByTestId(`task-card-${task.key}`)
    ).toHaveCount(0)
    await setChangesDetected(state, true)
  })

  test('S8 a repeated dispatch creates exactly one run and one worktree', async ({ request }) => {
    await cancelActiveRuns(request, state, state.project.key)
    const task = await createTask(request, state, state.project.key, `S8 idempotent ${Date.now()}`)

    const first = await api(request, state, 'POST', `/api/tasks/${task.key}/dispatch`, {})
    const second = await api(request, state, 'POST', `/api/tasks/${task.key}/dispatch`, {})
    // The dispatch route answers 201 for both calls: the second one returns
    // the run that already exists.
    expect(first.status).toBe(201)
    expect(second.status).toBe(201)

    const runs = await listRuns(request, state, state.project.key)
    expect(runs.filter((run) => run.taskId === task.id)).toHaveLength(1)

    const adapter = await adapterState(state)
    const workspaces = adapter.workspaces.filter((item) => item.workspaceId.includes(task.key!))
    expect(workspaces).toHaveLength(1)
  })

  test('S9 the project concurrency cap limits the running worktrees', async ({ request }) => {
    const cap = state.projects.cap
    await cancelActiveRuns(request, state, cap.key)
    const tasks: ApiTask[] = []
    for (let index = 0; index < 3; index += 1) {
      tasks.push(await createTask(request, state, cap.key, `S9 concurrency ${index} ${Date.now()}`))
    }
    for (const task of tasks) {
      await api(request, state, 'POST', `/api/tasks/${task.key}/dispatch`, {})
    }

    // Acceptance: with concurrency=2 at most two runs are active and the rest
    // stay queued in order.
    await expect
      .poll(async () => {
        const runs = await listRuns(request, state, cap.key)
        const active = runs.filter((run) => ['running', 'dispatching'].includes(run.state))
        return active.length
      })
      .toBeLessThanOrEqual(2)

    const runs = await listRuns(request, state, cap.key)
    const active = runs.filter((run) => ['running', 'dispatching'].includes(run.state))
    const queued = runs.filter((run) => run.state === 'queued')
    expect(active.length).toBeLessThanOrEqual(2)
    expect(queued.length).toBeGreaterThanOrEqual(1)
  })

  test('S10 projects stay isolated and the All view carries the project badge', async ({
    page
  }) => {
    const demoCard = page.getByTestId(taskCardTestId(state.tasks.demo))
    const otherCard = page.getByTestId(taskCardTestId(state.tasks.other))

    await page.getByTestId(`project-tab-${state.projects.demo.key}`).click()
    await expect(
      page.getByTestId('column-backlog').getByTestId(taskCardTestId(state.tasks.demo))
    ).toBeVisible()
    await expect(
      page.getByTestId('column-backlog').getByTestId(taskCardTestId(state.tasks.other))
    ).toHaveCount(0)

    await page.getByTestId('project-tab-all').click()
    await expect(
      page.getByTestId('column-backlog').getByTestId(taskCardTestId(state.tasks.demo))
    ).toBeVisible()
    await expect(
      page.getByTestId('column-backlog').getByTestId(taskCardTestId(state.tasks.other))
    ).toBeVisible()
    await expect(demoCard.locator('.project-badge')).toContainText(state.projects.demo.key)
    await expect(otherCard.locator('.project-badge')).toContainText(state.projects.other.key)
  })

  test('S11 an unmapped project refuses dispatch and explains how to fix it', async ({
    page,
    request
  }) => {
    const other = state.projects.other
    const task = await createTask(request, state, other.key, `S11 unmapped ${Date.now()}`)

    // The explicit dispatch call is refused with a repair hint.
    const response = await api(request, state, 'POST', `/api/tasks/${task.key}/dispatch`, {})
    expect(response.status).toBe(409)
    expect(JSON.stringify(response.body)).toContain('project_unmapped')

    // Moving the card into "doing" surfaces the same problem in the UI.
    await page.getByTestId(`project-tab-${other.key}`).click()
    await page.reload()
    const card = page.getByTestId(taskCardTestId(task))
    await expect(card).toBeVisible()
    await dragToColumn(page, card, page.getByTestId('column-doing'))
    await expect(page.getByTestId('toast')).toContainText('not mapped to an Orca repo', {
      timeout: 15_000
    })
  })

  test('S12 a restart keeps the runs, reconnects the stream and creates no duplicates', async ({
    page,
    context,
    request
  }) => {
    await cancelActiveRuns(request, state, state.project.key)
    const task = await createTask(request, state, state.project.key, `S12 restart ${Date.now()}`)
    await page.reload()

    const card = page.getByTestId(taskCardTestId(task))
    await dragToColumn(page, card, page.getByTestId('column-doing'))
    const run = await waitForRun(request, task, 30_000)
    expect(run.state).toBe('running')

    const second = await context.newPage()
    await second.goto(boardUrl(state))
    await expect(second.getByRole('heading', { name: 'Orca Board' })).toBeVisible()

    await restartBoard(state)

    // The board comes back with the same data ...
    await page.reload()
    await expect(page.getByTestId(taskCardTestId(task))).toBeVisible()
    const runs = await listRuns(request, state, state.project.key)
    expect(runs.filter((item) => item.taskId === task.id)).toHaveLength(1)

    // ... and the event stream reconnects on its own in every open tab.
    await expect(second.locator('.connection-connected')).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('.connection-connected')).toBeVisible({ timeout: 30_000 })

    const watcher = await createTask(request, state, state.project.key, `S12 live ${Date.now()}`)
    await page.reload()
    await dragToColumn(
      page,
      page.getByTestId(taskCardTestId(watcher)),
      page.getByTestId('column-todo')
    )
    await expect(
      second.getByTestId('column-todo').getByTestId(taskCardTestId(watcher))
    ).toBeVisible({ timeout: 15_000 })
    await second.close()
  })

  test('S13 a repeated GitHub webhook creates one card and does not loop', async ({
    page,
    request
  }) => {
    const repoName = state.project.repoPath.split('/').pop()!
    const payload = {
      action: 'opened',
      issue: {
        number: 42,
        title: `S13 webhook ${Date.now()}`,
        body: 'from github',
        state: 'open',
        html_url: 'https://example.test/issues/42',
        labels: [{ name: 'bug' }]
      },
      repository: { name: repoName, full_name: `acme/${repoName}` }
    }
    const post = async (body: unknown): Promise<number> => {
      const response = await request.post(`${state.url}/api/webhooks/github`, {
        headers: { 'content-type': 'application/json', 'x-github-event': 'issues' },
        data: JSON.stringify(body)
      })
      return response.status()
    }

    for (let index = 0; index < 3; index += 1) expect(await post(payload)).toBe(202)
    await page.reload()

    const tasks = await listTasks(request, state, state.project.key)
    const matching = tasks.filter((task) => task.title === payload.issue.title)
    expect(matching).toHaveLength(1)
    await expect(page.getByTestId(`task-card-${matching[0]!.key}`)).toBeVisible()

    // Closing the issue moves the card to done, and the repeated deliveries do
    // not create a second card.
    const closed = {
      ...payload,
      action: 'closed',
      issue: { ...payload.issue, state: 'closed' }
    }
    for (let index = 0; index < 3; index += 1) expect(await post(closed)).toBe(202)
    const after = await listTasks(request, state, state.project.key)
    expect(after.filter((task) => task.title === payload.issue.title)).toHaveLength(1)
    expect(after.find((task) => task.title === payload.issue.title)?.status).toBe('done')
  })

  test('S14 the board rejects requests without a valid token', async ({
    page,
    browser,
    request
  }) => {
    const missing = await api(request, state, 'GET', '/api/projects', undefined, null)
    expect(missing.status).toBe(401)
    const wrong = await api(request, state, 'GET', '/api/projects', undefined, 'not-the-token')
    expect(wrong.status).toBe(401)

    // The UI asks for a token instead of rendering the board. A fresh context
    // is used so the token stored by the other tabs cannot leak into it.
    const anonymousContext = await browser.newContext()
    const anonymous = await anonymousContext.newPage()
    await anonymous.goto(state.url)
    await expect(anonymous.locator('.token-gate')).toBeVisible()
    await anonymousContext.close()
    await expect(page.getByRole('heading', { name: 'Orca Board' })).toBeVisible()
  })
})
