<script setup>
import { computed, ref, watch } from 'vue';

const props = defineProps({ project: String, user: String, members: Array, revision: Number, api: Function });
const memberId = ref(props.user), report = ref(null), error = ref(''), busy = ref(false);
const categories = { working: '当前负责', pending: '待验收', accepted: '已验收', reviews: '已提交复核意见' };
const labels = { ASSIGNED: '已指派', IN_PROGRESS: '进行中', PENDING: '待验收', ACCEPTED: '已通过', RETURNED: '已退回', CANCELED: '已取消' };
const member = computed(() => props.members.find(item => item.id === memberId.value)?.id || props.user);

watch([member, () => props.revision], async ([selected], previous, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  if (previous[0] !== selected) report.value = null;
  busy.value = true;
  error.value = '';
  try {
    const result = await props.api('collaborate', 'contributions', { projectId: props.project, memberId: selected });
    if (current) report.value = result;
  } catch (failure) {
    if (current) error.value = failure.message;
  } finally { if (current) busy.value = false; }
}, { immediate: true });
</script>

<template>
  <section class="panel contribution-panel">
    <h3>项目贡献记录</h3>
    <label for="contribution-member">成员</label>
    <select id="contribution-member" v-model="memberId">
      <option v-if="!members.some(item => item.id === user)" :value="user">我</option>
      <option v-for="item in members" :value="item.id" :key="item.id">{{ item.displayName }}{{ item.id === user ? '（我）' : '' }}</option>
    </select>
    <p v-if="busy" class="hint" role="status">正在读取项目贡献…</p>
    <p v-if="error" class="notice error" role="alert">{{ error }}</p>
    <div v-if="report" class="contribution-grid">
      <section v-for="(label, key) in categories" :key="key" :aria-label="label">
        <h4>{{ label }} <span class="pill">{{ report[key].length === 500 ? '最近 500 项' : report[key].length + ' 项' }}</span></h4>
        <ul v-if="report[key].length">
          <li v-for="entry in report[key]" :key="entry.taskId + '/' + entry.roundNo">
            <span>{{ entry.title }}</span><small>{{ labels[entry.status] }}{{ key === 'reviews' ? ' · 第 ' + entry.roundNo + ' 轮' : '' }}</small>
          </li>
        </ul>
        <p v-else class="hint">暂无记录</p>
      </section>
    </div>
  </section>
</template>
