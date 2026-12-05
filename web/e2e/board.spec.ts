import { expect, test, type Page } from '@playwright/test'
import { boardUrl, loadState, taskCardTestId } from './state.ts'
import {
  cardIndex,
  createTask,
  dragCard,
  dragToColumn,
  listTasks,
  type ApiTask
} from './helpers.ts'

const state = loadState()
/** The UI suite works in its own project so the acceptance scenarios cannot
 * fill up the columns it drags in. */
const uiProject = state.projects.ui

/** Index of a card inside its column, -1 when the card is not rendered. */
async function indexOf(column: Parameters<typeof cardIndex>[0], task: ApiTask): Promise<number> {
  return cardIndex(column, taskCardTestId(task))
}

test.describe('Orca Board', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(boardUrl(state))
    await expect(page.getByRole('heading', { name: 'Orca Board' })).toBeVisible()
    await expect(page.getByTestId(`project-tab-${uiProject.key}`)).toBeVisible()
  })

  test('board loads with projects and seeded task', async ({ page }) => {
    await expect(page.getByTestId('project-tabs')).toBeVisible()
    await expect(page.getByTestId('project-tab-all')).toContainText('All')
    await expect(page.getByTestId(`project-tab-${uiProject.key}`)).toContainText(uiProject.key)
    await expect(page.getByTestId(`project-tab-${uiProject.key}`)).toContainText(uiProject.name)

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

  test('project switcher toggles between All and a single project', async ({ page, request }) => {
    const own = await createTask(request, state, uiProject.key, `E2E switcher ${Date.now()}`)
    const all = page.getByTestId('project-tab-all')
    const project = page.getByTestId(`project-tab-${uiProject.key}`)
    const card = page.getByTestId(taskCardTestId(own))

    await expect(all).toHaveClass(/active/)
    await expect(project).not.toHaveClass(/active/)

    await project.click()
    await expect(project).toHaveClass(/active/)
    await expect(all).not.toHaveClass(/active/)
    await expect(card).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`project=${uiProject.key}`))

    await all.click()
    await expect(all).toHaveClass(/active/)
    await expect(project).not.toHaveClass(/active/)
    await expect(card).toBeVisible()
    await expect(page).not.toHaveURL(new RegExp(`project=${uiProject.key}`))
  })

  test('dragging a card onto another card reorders the column', async ({ page, request }) => {
    const first = await createTask(request, state, uiProject.key, `E2E reorder first ${Date.now()}`)
    const second = await createTask(
      request,
      state,
      uiProject.key,
      `E2E reorder second ${Date.now()}`
    )
    const third = await createTask(request, state, uiProject.key, `E2E reorder third ${Date.now()}`)
    await page.reload()

    const todo = page.getByTestId('column-todo')
    const firstCard = page.getByTestId(taskCardTestId(first))
    const secondCard = page.getByTestId(taskCardTestId(second))
    await expect(firstCard).toBeVisible()
    await expect(secondCard).toBeVisible()
    await expect(page.getByTestId(taskCardTestId(third))).toBeVisible()

    // The cards were appended to the column, so they read first/second/third.
    expect(await indexOf(todo, first)).toBeLessThan(await indexOf(todo, second))
    expect(await indexOf(todo, second)).toBeLessThan(await indexOf(todo, third))

    // Drop "first" on the lower half of "second": it lands between second and
    // third instead of being appended to the end of the column.
    await dragCard(page, firstCard, secondCard, 'after')

    await expect
      .poll(async () => {
        const firstIndex = await indexOf(todo, first)
        const secondIndex = await indexOf(todo, second)
        const thirdIndex = await indexOf(todo, third)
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
    let tasks = await listTasks(request, state, uiProject.key)
    let movedFirst = tasks.find((task) => task.key === first.key)
    let movedSecond = tasks.find((task) => task.key === second.key)
    let movedThird = tasks.find((task) => task.key === third.key)
    expect(movedSecond?.position).toBeLessThan(movedFirst?.position ?? 0)
    expect(movedFirst?.position).toBeLessThan(movedThird?.position ?? 0)

    // Dropping on the upper half of "second" moves the card in front of it.
    await dragCard(page, firstCard, secondCard, 'before')

    await expect
      .poll(async () => {
        const firstIndex = await indexOf(todo, first)
        const secondIndex = await indexOf(todo, second)
        const thirdIndex = await indexOf(todo, third)
        return (
          firstIndex !== -1 &&
          secondIndex !== -1 &&
          thirdIndex !== -1 &&
          firstIndex < secondIndex &&
          secondIndex < thirdIndex
        )
      })
      .toBe(true)

    tasks = await listTasks(request, state, uiProject.key)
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
    const source = await createTask(request, state, uiProject.key, `E2E cross source ${Date.now()}`)
    const target = await createTask(
      request,
      state,
      uiProject.key,
      `E2E cross target ${Date.now()}`,
      'doing'
    )
    await page.reload()

    const sourceCard = page.getByTestId(taskCardTestId(source))
    const targetCard = page.getByTestId(taskCardTestId(target))
    await expect(sourceCard).toBeVisible()
    await expect(targetCard).toBeVisible()

    await dragCard(page, sourceCard, targetCard, 'before')

    await expect
      .poll(async () => {
        const tasks = await listTasks(request, state, uiProject.key)
        return tasks.find((task) => task.key === source.key)?.status
      })
      .toBe('doing')

    const tasks = await listTasks(request, state, uiProject.key)
    const moved = tasks.find((task) => task.key === source.key)
    const anchor = tasks.find((task) => task.key === target.key)
    expect(moved?.position).toBeLessThan(anchor?.position ?? 0)
  })

  test('dragging a card onto an empty column appends it there', async ({ page, request }) => {
    const source = await createTask(request, state, uiProject.key, `E2E empty source ${Date.now()}`)
    await page.reload()

    const sourceCard = page.getByTestId(taskCardTestId(source))
    await expect(sourceCard).toBeVisible()

    // "done" is empty in the seeded board: dropping on the column background
    // appends the card to the end of that column.
    const done = page.getByTestId('column-done')
    await dragToColumn(page, sourceCard, done)

    await expect
      .poll(async () => {
        const tasks = await listTasks(request, state, uiProject.key)
        return tasks.find((task) => task.key === source.key)?.status
      })
      .toBe('done')
  })
})
