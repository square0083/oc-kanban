import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { boardUrl, loadState, taskCardTestId } from './state.ts'

const state = loadState()

interface ApiTask {
  id: string
  key?: string
  title: string
  status: string
  position: number
}

async function createTask(
  request: APIRequestContext,
  status: string,
  title: string
): Promise<ApiTask> {
  const response = await request.post(`${state.url}/api/tasks`, {
    headers: { authorization: `Bearer ${state.token}` },
    data: {
      project: state.project.key,
      title,
      description: 'Created by web/e2e/board.spec.ts',
      status,
      priority: 2,
      sourceKind: 'api'
    }
  })
  expect(response.ok()).toBe(true)
  const payload = (await response.json()) as { ok: boolean; data: ApiTask }
  expect(payload.ok).toBe(true)
  return payload.data
}

async function listTasks(request: APIRequestContext, project: string): Promise<ApiTask[]> {
  const response = await request.get(`${state.url}/api/tasks?project=${project}`, {
    headers: { authorization: `Bearer ${state.token}` }
  })
  expect(response.ok()).toBe(true)
  const payload = (await response.json()) as { ok: boolean; data: ApiTask[] }
  expect(payload.ok).toBe(true)
  return payload.data
}

/** Index of a card inside its column, -1 when the card is not rendered. */
async function cardIndex(column: Locator, task: ApiTask): Promise<number> {
  return column.evaluate((node, wanted) => {
    const cards = Array.from(node.querySelectorAll('.card'))
    return cards.findIndex((card) => card.getAttribute('data-testid') === wanted)
  }, taskCardTestId(task))
}

/**
 * Drags a card with a real pointer sequence. dnd-kit needs a `pointerdown`
 * followed by more than `distance` (6px) of movement before the drag starts,
 * and the drop position is decided by the pointer coordinates.
 */
async function dragTo(page: Page, source: Locator, endX: number, endY: number): Promise<void> {
  const from = await source.boundingBox()
  if (!from) throw new Error('card bounding box is unavailable')

  const startX = from.x + from.width / 2
  const startY = from.y + from.height / 2

  await page.mouse.move(startX, startY)
  await page.mouse.down()
  await page.mouse.move(startX, startY + 12, { steps: 4 })
  await page.mouse.move(endX, endY, { steps: 15 })
  // Give dnd-kit a frame to register the last pointer position before the
  // button is released, otherwise the drop can resolve to a stale target.
  await page.waitForTimeout(150)
  await page.mouse.up()
}

/** Drops a card on the upper or lower half of the target card. */
async function dragCard(
  page: Page,
  source: Locator,
  target: Locator,
  placement: 'before' | 'after'
): Promise<void> {
  const to = await target.boundingBox()
  if (!to) throw new Error('card bounding box is unavailable')
  const endX = to.x + to.width / 2
  const endY = placement === 'after' ? to.y + to.height * 0.8 : to.y + to.height * 0.2
  await dragTo(page, source, endX, endY)
}

test.describe('Orca Board', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(boardUrl(state))
    await expect(page.getByRole('heading', { name: 'Orca Board' })).toBeVisible()
    await expect(page.getByTestId(`project-tab-${state.project.key}`)).toBeVisible()
  })

  test('board loads with projects and seeded task', async ({ page }) => {
    await expect(page.getByTestId('project-tabs')).toBeVisible()
    await expect(page.getByTestId('project-tab-all')).toContainText('All')
    await expect(page.getByTestId(`project-tab-${state.project.key}`)).toContainText(
      state.project.key
    )
    await expect(page.getByTestId(`project-tab-${state.project.key}`)).toContainText(
      state.project.name
    )

    for (const status of ['backlog', 'todo', 'doing', 'review', 'done']) {
      await expect(page.getByTestId(`column-${status}`)).toBeVisible()
    }

    const card = page.getByTestId(taskCardTestId(state.task))
    await expect(card).toBeVisible()
    await expect(card).toContainText(state.task.title)
  })

  test('creating a task through the UI shows it on the board', async ({ page }) => {
    const title = `UI task ${Date.now()}`
    await page.getByTestId('new-task-button').click()
    await expect(page.getByTestId('new-task-dialog')).toBeVisible()
    await page.locator('#task-title').fill(title)
    await page.getByTestId('create-task-submit').click()

    await expect(page.getByTestId('new-task-dialog')).toHaveCount(0)
    await expect(page.locator('.card').filter({ hasText: title })).toBeVisible()
  })

  test('opening a task drawer and adding a comment', async ({ page }) => {
    await page.getByTestId(taskCardTestId(state.task)).click()
    const drawer = page.getByTestId('task-drawer')
    await expect(drawer).toBeVisible()
    await expect(drawer.locator('.title-input')).toHaveValue(state.task.title)

    const comment = `E2E comment ${Date.now()}`
    await page.getByTestId('comment-input').fill(comment)
    await page.getByTestId('comment-submit').click()

    await expect(drawer.getByText(comment)).toBeVisible()
    await expect(page.getByTestId('comment-input')).toHaveValue('')
  })

  test('project switcher toggles between All and a single project', async ({ page }) => {
    const all = page.getByTestId('project-tab-all')
    const project = page.getByTestId(`project-tab-${state.project.key}`)
    const card = page.getByTestId(taskCardTestId(state.task))

    await expect(all).toHaveClass(/active/)
    await expect(project).not.toHaveClass(/active/)

    await project.click()
    await expect(project).toHaveClass(/active/)
    await expect(all).not.toHaveClass(/active/)
    await expect(card).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`project=${state.project.key}`))

    await all.click()
    await expect(all).toHaveClass(/active/)
    await expect(project).not.toHaveClass(/active/)
    await expect(card).toBeVisible()
    await expect(page).not.toHaveURL(new RegExp(`project=${state.project.key}`))
  })

  test('dragging a card onto another card reorders the column', async ({ page, request }) => {
    const first = await createTask(request, 'todo', `E2E reorder first ${Date.now()}`)
    const second = await createTask(request, 'todo', `E2E reorder second ${Date.now()}`)
    const third = await createTask(request, 'todo', `E2E reorder third ${Date.now()}`)
    await page.reload()

    const todo = page.getByTestId('column-todo')
    const firstCard = page.getByTestId(taskCardTestId(first))
    const secondCard = page.getByTestId(taskCardTestId(second))
    await expect(firstCard).toBeVisible()
    await expect(secondCard).toBeVisible()
    await expect(page.getByTestId(taskCardTestId(third))).toBeVisible()

    // The cards were appended to the column, so they read first/second/third.
    expect(await cardIndex(todo, first)).toBeLessThan(await cardIndex(todo, second))
    expect(await cardIndex(todo, second)).toBeLessThan(await cardIndex(todo, third))

    // Drop "first" on the lower half of "second": it lands between second and
    // third instead of being appended to the end of the column.
    await dragCard(page, firstCard, secondCard, 'after')

    await expect
      .poll(async () => {
        const firstIndex = await cardIndex(todo, first)
        const secondIndex = await cardIndex(todo, second)
        const thirdIndex = await cardIndex(todo, third)
        return (
          firstIndex !== -1 &&
          secondIndex !== -1 &&
          thirdIndex !== -1 &&
          secondIndex < firstIndex &&
          firstIndex < thirdIndex
        )
      })
      .toBe(true)

    // The server stores the new order as fractional positions.
    let tasks = await listTasks(request, state.project.key)
    let movedFirst = tasks.find((task) => task.key === first.key)
    let movedSecond = tasks.find((task) => task.key === second.key)
    let movedThird = tasks.find((task) => task.key === third.key)
    expect(movedSecond?.position).toBeLessThan(movedFirst?.position ?? 0)
    expect(movedFirst?.position).toBeLessThan(movedThird?.position ?? 0)

    // Dropping on the upper half of "second" moves the card in front of it.
    await dragCard(page, firstCard, secondCard, 'before')

    await expect
      .poll(async () => {
        const firstIndex = await cardIndex(todo, first)
        const secondIndex = await cardIndex(todo, second)
        const thirdIndex = await cardIndex(todo, third)
        return (
          firstIndex !== -1 &&
          secondIndex !== -1 &&
          thirdIndex !== -1 &&
          firstIndex < secondIndex &&
          secondIndex < thirdIndex
        )
      })
      .toBe(true)

    tasks = await listTasks(request, state.project.key)
    movedFirst = tasks.find((task) => task.key === first.key)
    movedSecond = tasks.find((task) => task.key === second.key)
    movedThird = tasks.find((task) => task.key === third.key)
    expect(movedFirst?.position).toBeLessThan(movedSecond?.position ?? 0)
    expect(movedSecond?.position).toBeLessThan(movedThird?.position ?? 0)
  })

  test('dragging a card onto a card in another column moves it next to that card', async ({
    page,
    request
  }) => {
    const source = await createTask(request, 'todo', `E2E cross source ${Date.now()}`)
    const target = await createTask(request, 'doing', `E2E cross target ${Date.now()}`)
    await page.reload()

    const sourceCard = page.getByTestId(taskCardTestId(source))
    const targetCard = page.getByTestId(taskCardTestId(target))
    await expect(sourceCard).toBeVisible()
    await expect(targetCard).toBeVisible()

    await dragCard(page, sourceCard, targetCard, 'before')

    await expect
      .poll(async () => {
        const tasks = await listTasks(request, state.project.key)
        return tasks.find((task) => task.key === source.key)?.status
      })
      .toBe('doing')

    const tasks = await listTasks(request, state.project.key)
    const moved = tasks.find((task) => task.key === source.key)
    const anchor = tasks.find((task) => task.key === target.key)
    expect(moved?.position).toBeLessThan(anchor?.position ?? 0)
  })

  test('dragging a card onto an empty column appends it there', async ({ page, request }) => {
    const source = await createTask(request, 'todo', `E2E empty source ${Date.now()}`)
    await page.reload()

    const sourceCard = page.getByTestId(taskCardTestId(source))
    await expect(sourceCard).toBeVisible()

    // "done" is empty in the seeded board: dropping on the column background
    // appends the card to the end of that column.
    const done = page.getByTestId('column-done')
    const box = await done.boundingBox()
    if (!box) throw new Error('column bounding box is unavailable')
    await dragTo(page, sourceCard, box.x + box.width / 2, box.y + box.height - 14)

    await expect
      .poll(async () => {
        const tasks = await listTasks(request, state.project.key)
        return tasks.find((task) => task.key === source.key)?.status
      })
      .toBe('done')
  })
})
