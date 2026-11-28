import 'package:flutter/material.dart';
import '../services/mavo_api.dart';
import '../theme/yuku_theme.dart';

class NotificationsScreen extends StatefulWidget {
  const NotificationsScreen({super.key});
  @override
  State<NotificationsScreen> createState() => _NotificationsScreenState();
}

class _NotificationsScreenState extends State<NotificationsScreen> {
  late Future<List<Map<String, dynamic>>> _future;
  bool _marking = false;

  @override
  void initState() {
    super.initState();
    _future = MavoApi.notifications();
    _markRead();
  }

  Future<void> _markRead() async {
    if (_marking) return;
    _marking = true;
    try {
      await MavoApi.markNotificationsRead();
    } catch (_) {
      // Keep the notification list usable if marking as read fails.
    } finally {
      _marking = false;
    }
  }

  Future<void> _refresh() async {
    setState(() => _future = MavoApi.notifications());
    await _markRead();
  }

  IconData _icon(String type) {
    switch (type.toUpperCase()) {
      case 'MESSAGE': return Icons.chat_bubble_outline_rounded;
      case 'FOLLOW': return Icons.person_add_alt_1_rounded;
      case 'LIKE': return Icons.favorite_border_rounded;
      case 'COMMENT': return Icons.mode_comment_outlined;
      case 'BOOKING': return Icons.calendar_month_outlined;
      default: return Icons.notifications_none_rounded;
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    backgroundColor: MavoColors.background,
    appBar: AppBar(title: const Text('Notifikasi', style: TextStyle(fontWeight: FontWeight.w900))),
    body: FutureBuilder<List<Map<String, dynamic>>>(
      future: _future,
      builder: (context, snapshot) {
        if (snapshot.connectionState == ConnectionState.waiting) {
          return const Center(child: CircularProgressIndicator());
        }
        if (snapshot.hasError) {
          return Center(child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              const Icon(Icons.cloud_off_outlined, size: 42, color: MavoColors.muted),
              const SizedBox(height: 10),
              const Text('Notifikasi belum bisa dimuat.', style: TextStyle(fontWeight: FontWeight.w700)),
              const SizedBox(height: 8),
              OutlinedButton(onPressed: _refresh, child: const Text('Coba lagi')),
            ]),
          ));
        }
        final items = snapshot.data ?? [];
        if (items.isEmpty) {
          return RefreshIndicator(onRefresh: _refresh, child: ListView(children: const [
            SizedBox(height: 130),
            Icon(Icons.notifications_none_rounded, size: 54, color: MavoColors.muted),
            SizedBox(height: 12),
            Center(child: Text('Belum ada notifikasi', style: TextStyle(fontWeight: FontWeight.w800))),
            SizedBox(height: 5),
            Center(child: Text('Aktivitas akun kamu akan muncul di sini.', style: TextStyle(color: MavoColors.muted, fontSize: 12))),
          ]));
        }
        return RefreshIndicator(onRefresh: _refresh, child: ListView.separated(
          padding: const EdgeInsets.symmetric(vertical: 8),
          itemCount: items.length,
          separatorBuilder: (_, __) => const Divider(height: 1, indent: 76),
          itemBuilder: (context, index) {
            final item = items[index];
            final actor = (item['actorName'] ?? 'MAVO').toString();
            final message = (item['message'] ?? 'Ada aktivitas baru di akun kamu.').toString();
            final type = (item['type'] ?? '').toString();
            return ListTile(
              contentPadding: const EdgeInsets.symmetric(horizontal: 18, vertical: 7),
              leading: CircleAvatar(
                backgroundColor: MavoColors.violetSoft,
                child: Icon(_icon(type), color: MavoColors.violet),
              ),
              title: Text(actor, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 13)),
              subtitle: Padding(padding: const EdgeInsets.only(top: 3), child: Text(message, style: const TextStyle(fontSize: 12))),
              trailing: item['readAt'] == null
                ? Container(width: 8, height: 8, decoration: const BoxDecoration(color: MavoColors.violet, shape: BoxShape.circle))
                : null,
            );
          },
        ));
      },
    ),
  );
}
