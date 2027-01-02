import { ElMessage, type MessageHandler } from 'element-plus';

let editNotice: MessageHandler | undefined;

// 连续编辑时只替换上一条排班成功提示，避免堆叠到工具栏。
export function showScheduleSuccess(message: string) {
  editNotice?.close();
  const notice = ElMessage.success({
    message,
    placement: 'bottom',
    customClass: 'schedule-edit-success',
    onClose: () => {
      if (editNotice === notice) editNotice = undefined;
    },
  });
  editNotice = notice;
}
