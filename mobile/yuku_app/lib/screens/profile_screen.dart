import 'dart:io';
import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';
import 'package:share_plus/share_plus.dart';
import '../theme/yuku_theme.dart';
import '../services/mavo_api.dart';
import 'creator_verification_screen.dart';
import 'provider_center_screen.dart';

class ProfileScreen extends StatefulWidget {
  const ProfileScreen({super.key});
  @override
  State<ProfileScreen> createState() => _ProfileScreenState();
}

class _ProfileScreenState extends State<ProfileScreen> {
  bool _loading = true;
  bool _saving = false;
  String? _error;
  String? _avatarUrl;
  String _userId = '';
  Map<String, dynamic> _profile = {};
  List<Map<String, dynamic>> _posts = [];
  List<Map<String, dynamic>> _taggedPosts = [];
  int _tab = 0;
  final _picker = ImagePicker();

  @override
  void initState() { super.initState(); _loadProfile(); }

  String get _name => _profile['displayName']?.toString() ?? 'Nama Pengguna';
  String get _bio => _profile['bio']?.toString() ?? '';
  String get _location {
    final city = (_profile['city'] ?? '').toString();
    final province = (_profile['province'] ?? '').toString();
    return [city, province].where((v) => v.trim().isNotEmpty).join(', ');
  }

  Future<void> _loadProfile() async {
    try {
      final me = await MavoApi.me();
      final id = me['id']?.toString() ?? '';
      if (id.isEmpty) throw Exception('ID akun tidak ditemukan.');
      final profile = await MavoApi.profile(id);
      final posts = await MavoApi.posts(authorId: id);
      List<Map<String, dynamic>> tagged = [];
      try { tagged = await MavoApi.taggedPosts(id); } catch (_) {}
      String? avatar;
      final mediaId = profile['avatarMediaId']?.toString();
      if (mediaId != null && mediaId.isNotEmpty) {
        try { avatar = await MavoApi.mediaUrl(mediaId); } catch (_) {}
      } else {
        final raw = profile['avatarUrl']?.toString();
        if (raw != null && raw.startsWith('https://')) avatar = raw;
      }
      if (!mounted) return;
      setState(() { _userId = id; _profile = profile; _posts = posts; _taggedPosts = tagged; _avatarUrl = avatar; _loading = false; _error = null; });
    } catch (e) {
      if (!mounted) return;
      setState(() { _loading = false; _error = e.toString().replaceFirst('Exception: ', ''); });
    }
  }

  Future<void> _editProfile() async {
    final name = TextEditingController(text: _name);
    final bio = TextEditingController(text: _bio);
    final city = TextEditingController(text: (_profile['city'] ?? '').toString());
    final province = TextEditingController(text: (_profile['province'] ?? '').toString());
    final username = TextEditingController(text: (_profile['username'] ?? '').toString());
    XFile? selectedAvatar;
    final saved = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(builder: (context, setDialogState) => AlertDialog(
        title: const Text('Lengkapi profil'),
        content: SingleChildScrollView(child: Column(mainAxisSize: MainAxisSize.min, children: [
          GestureDetector(
            onTap: () async {
              final file = await _picker.pickImage(source: ImageSource.gallery, imageQuality: 86, maxWidth: 1200);
              if (file != null) setDialogState(() => selectedAvatar = file);
            },
            child: CircleAvatar(radius: 38, backgroundColor: MavoColors.violetSoft,
              backgroundImage: selectedAvatar != null ? FileImage(File(selectedAvatar!.path)) : (_avatarUrl != null ? NetworkImage(_avatarUrl!) : null) as ImageProvider?,
              child: selectedAvatar == null && _avatarUrl == null ? const Icon(Icons.camera_alt_outlined, size: 28) : null),
          ),
          const SizedBox(height: 6),
          const Text('Ketuk foto untuk mengganti', style: TextStyle(fontSize: 11)),
          const SizedBox(height: 12),
          TextField(controller: name, maxLength: 40, decoration: const InputDecoration(labelText: 'Nama tampilan')),
          TextField(controller: bio, maxLength: 1000, maxLines: 3, decoration: const InputDecoration(labelText: 'Bio')),
          TextField(controller: city, maxLength: 100, decoration: const InputDecoration(labelText: 'Kota')),
          TextField(controller: province, maxLength: 100, decoration: const InputDecoration(labelText: 'Provinsi')),
          TextField(controller: username, maxLength: 24, decoration: const InputDecoration(labelText: 'Username', prefixText: '@', helperText: '3–24 karakter: huruf kecil, angka, garis bawah')),
        ])),
        actions: [
          TextButton(onPressed: () => Navigator.pop(dialogContext, false), child: const Text('Batal')),
          FilledButton(onPressed: () => Navigator.pop(dialogContext, true), child: const Text('Simpan')),
        ],
      )),
    );
    if (saved == true && mounted) {
      try {
        setState(() => _saving = true);
        Map<String, dynamic>? avatarMedia;
        if (selectedAvatar != null) avatarMedia = await MavoApi.uploadProfileAvatar(selectedAvatar!);
        final updated = await MavoApi.updateProfile(
          displayName: name.text, bio: bio.text, city: city.text, province: province.text, avatarMedia: avatarMedia, username: username.text);
        if (!mounted) return;
        setState(() { _profile = {..._profile, ...updated}; _saving = false; });
        await _loadProfile();
        if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Profil berhasil diperbarui.')));
      } catch (e) {
        if (mounted) { setState(() => _saving = false); ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.toString().replaceFirst('Exception: ', '')))); }
      }
    }
    name.dispose(); bio.dispose(); city.dispose(); province.dispose(); username.dispose();
  }

  Future<void> _showRelations(String type) async {
    try {
      final users = await MavoApi.userRelations(_userId, type: type);
      if (!mounted) return;
      await showModalBottomSheet<void>(context: context, showDragHandle: true, builder: (ctx) => SafeArea(
        child: SizedBox(height: 420, child: Column(children: [
          Padding(padding: const EdgeInsets.all(16), child: Text(type == 'followers' ? 'Pengikut' : 'Mengikuti', style: const TextStyle(fontSize: 18, fontWeight: FontWeight.bold))),
          Expanded(child: users.isEmpty
            ? const Center(child: Text('Belum ada pengguna.'))
            : ListView.builder(itemCount: users.length, itemBuilder: (_, i) {
                final user = users[i];
                return ListTile(leading: const CircleAvatar(child: Icon(Icons.person_outline)),
                  title: Text(user['displayName']?.toString() ?? 'Pengguna'),
                  subtitle: Text(user['following'] == true ? 'Saling terhubung' : 'Pengguna MAVO'));
              })),
        ])),
      ));
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Gagal memuat daftar: $e')));
    }
  }

  Future<void> _shareProfile() async {
    final username = (_profile['username'] ?? '').toString();
    final label = username.isNotEmpty ? '@$username' : _name;
    await Share.share('Temukan saya di MAVO: $label\nID profil: $_userId');
  }

  Future<void> _openBlockedUsers() async {
    try {
      final users = await MavoApi.blockedUsers();
      if (!mounted) return;
      await showModalBottomSheet<void>(context: context, isScrollControlled: true, showDragHandle: true,
        builder: (ctx) => SafeArea(child: SizedBox(height: 480, child: Column(children: [
          const Padding(padding: EdgeInsets.all(16), child: Text('Akun yang diblokir', style: TextStyle(fontSize: 18, fontWeight: FontWeight.bold))),
          Expanded(child: users.isEmpty ? const Center(child: Text('Belum ada akun yang diblokir.')) :
            ListView.builder(itemCount: users.length, itemBuilder: (_, i) {
              final user = users[i];
              return ListTile(title: Text(user['displayName']?.toString() ?? 'Pengguna'),
                subtitle: Text(user['username'] == null ? 'Akun MAVO' : '@${user['username']}'),
                trailing: TextButton(onPressed: () async {
                  await MavoApi.unblockUser(user['id'].toString());
                  if (ctx.mounted) Navigator.pop(ctx);
                  if (mounted) _openBlockedUsers();
                }, child: const Text('Buka blokir')));
            })),
        ]))));
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Gagal memuat daftar blokir: $e')));
    }
  }

  Future<void> _openStoryArchive() async {
    try {
      final stories = await MavoApi.storyArchive();
      if (!mounted) return;
      await showModalBottomSheet<void>(context: context, isScrollControlled: true, showDragHandle: true,
        builder: (ctx) => SafeArea(child: SizedBox(height: 500, child: Column(children: [
          const Padding(padding: EdgeInsets.all(16), child: Text('Arsip Stories', style: TextStyle(fontSize: 18, fontWeight: FontWeight.bold))),
          Expanded(child: stories.isEmpty ? const Center(child: Text('Belum ada story di arsip.')) :
            ListView.builder(itemCount: stories.length, itemBuilder: (_, i) {
              final story = stories[i];
              return ListTile(leading: const CircleAvatar(child: Icon(Icons.auto_stories_outlined)),
                title: Text(story['content']?.toString().isNotEmpty == true ? story['content'].toString() : 'Story dengan media'),
                subtitle: Text('Dibuat: ${story['createdAt'] ?? '-'}'));
            })),
        ]))));
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Arsip story gagal dimuat: $e')));
    }
  }

  Future<void> _changePassword() async {
    final current = TextEditingController();
    final next = TextEditingController();
    final confirm = TextEditingController();
    try {
      final ok = await showDialog<bool>(context: context, builder: (dialogContext) => AlertDialog(
        title: const Text('Ubah password'),
        content: SingleChildScrollView(child: Column(mainAxisSize: MainAxisSize.min, children: [
          TextField(controller: current, obscureText: true, decoration: const InputDecoration(labelText: 'Password saat ini')),
          TextField(controller: next, obscureText: true, decoration: const InputDecoration(labelText: 'Password baru (min. 10 karakter)')),
          TextField(controller: confirm, obscureText: true, decoration: const InputDecoration(labelText: 'Ulangi password baru')),
        ])),
        actions: [
          TextButton(onPressed: () => Navigator.pop(dialogContext, false), child: const Text('Batal')),
          FilledButton(onPressed: () => Navigator.pop(dialogContext, true), child: const Text('Simpan')),
        ],
      ));
      if (ok != true || !mounted) return;
      if (next.text.length < 10 || next.text != confirm.text) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Password baru minimal 10 karakter dan harus sama dengan konfirmasi.')));
        return;
      }
      await MavoApi.changePassword(currentPassword: current.text, newPassword: next.text);
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Password berhasil diperbarui.')));
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Gagal mengubah password: $e')));
    } finally { current.dispose(); next.dispose(); confirm.dispose(); }
  }

  Future<void> _openProfileSettings() async {
    bool isPrivate = _profile['isPrivate'] == true;
    await showModalBottomSheet<void>(context: context, showDragHandle: true, isScrollControlled: true,
      builder: (sheetContext) => StatefulBuilder(builder: (context, setSheetState) => SafeArea(
        child: Padding(padding: const EdgeInsets.fromLTRB(20, 8, 20, 24), child: Column(mainAxisSize: MainAxisSize.min, children: [
          const Align(alignment: Alignment.centerLeft, child: Text('Pengaturan profil & akun', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w900))),
          SwitchListTile(contentPadding: EdgeInsets.zero, value: isPrivate, title: const Text('Akun privat'),
            subtitle: const Text('Hanya pengikut yang dapat melihat postingan akun privat.'),
            onChanged: (value) async {
              try {
                await MavoApi.updateProfile(displayName: _name, bio: _bio, isPrivate: value);
                setSheetState(() => isPrivate = value);
                if (mounted) setState(() => _profile = {..._profile, 'isPrivate': value});
              } catch (e) {
                if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Gagal mengubah privasi: $e')));
              }
            }),
          ListTile(leading: const Icon(Icons.block_outlined), title: const Text('Akun yang diblokir'), onTap: () { Navigator.pop(sheetContext); _openBlockedUsers(); }),
          ListTile(leading: const Icon(Icons.archive_outlined), title: const Text('Arsip Stories'), onTap: () { Navigator.pop(sheetContext); _openStoryArchive(); }),
          ListTile(leading: const Icon(Icons.lock_outline), title: const Text('Ubah password'), subtitle: const Text('Perbarui keamanan akun'), onTap: () { Navigator.pop(sheetContext); _changePassword(); }),
          ListTile(leading: const Icon(Icons.devices_outlined), title: const Text('Keluar dari semua perangkat'), onTap: () async {
            final confirmAll = await showDialog<bool>(context: context, builder: (d) => AlertDialog(
              title: const Text('Akhiri semua sesi?'), content: const Text('Semua perangkat akan dikeluarkan, termasuk perangkat ini.'),
              actions: [TextButton(onPressed: () => Navigator.pop(d, false), child: const Text('Batal')), FilledButton(onPressed: () => Navigator.pop(d, true), child: const Text('Keluar semua'))]));
            if (confirmAll == true) {
              try { await MavoApi.logoutAll(); if (mounted) Navigator.of(context).popUntil((route) => route.isFirst); }
              catch (e) { if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Gagal mengakhiri sesi: $e'))); }
            }
          }),
          ListTile(leading: const Icon(Icons.logout), title: const Text('Keluar dari akun'), onTap: () async {
            final confirm = await showDialog<bool>(context: context, builder: (d) => AlertDialog(
              title: const Text('Keluar dari MAVO?'), content: const Text('Kamu perlu login kembali untuk menggunakan akun ini.'),
              actions: [TextButton(onPressed: () => Navigator.pop(d, false), child: const Text('Batal')), FilledButton(onPressed: () => Navigator.pop(d, true), child: const Text('Keluar'))]));
            if (confirm == true) { await MavoApi.logout(); if (mounted) Navigator.of(context).popUntil((route) => route.isFirst); }
          }),
        ])),
      )));
  }

  Future<void> _openCreatorVerification() async {
    await Navigator.push(context, MaterialPageRoute(builder: (_) => const CreatorVerificationScreen()));
    if (mounted) _loadProfile();
  }

  Widget _avatar({double radius = 42}) => CircleAvatar(
    radius: radius, backgroundColor: MavoColors.violetSoft,
    backgroundImage: _avatarUrl == null ? null : NetworkImage(_avatarUrl!),
    child: _avatarUrl == null ? Icon(Icons.person_rounded, size: radius, color: MavoColors.violet) : null,
  );

  Widget _stat(String value, String label, VoidCallback onTap) => Expanded(
    child: InkWell(onTap: onTap, child: Column(children: [
      Text(value, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w900, color: MavoColors.midnight)),
      const SizedBox(height: 3), Text(label, style: const TextStyle(fontSize: 10, color: MavoColors.muted)),
    ])),
  );

  Widget _postGrid({bool videoOnly = false}) {
    final visiblePosts = videoOnly ? _posts.where((post) { final media = post['media']; return media is List && media.any((item) => item is Map && item['mediaType'] == 'VIDEO'); }).toList() : _posts;
    if (visiblePosts.isEmpty) return const Padding(padding: EdgeInsets.all(34), child: Column(children: [
      Icon(Icons.photo_library_outlined, size: 42, color: MavoColors.muted),
      SizedBox(height: 8), Text('Belum ada postingan', style: TextStyle(fontWeight: FontWeight.w800)),
      Text('Postingan yang kamu bagikan akan muncul di sini.', style: TextStyle(fontSize: 11, color: MavoColors.muted)),
    ]));
    return GridView.builder(shrinkWrap: true, physics: const NeverScrollableScrollPhysics(),
      itemCount: visiblePosts.length, gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(crossAxisCount: 3, crossAxisSpacing: 3, mainAxisSpacing: 3),
      itemBuilder: (context, index) {
        final post = visiblePosts[index];
        final media = post['media'] is List ? List<Map<String, dynamic>>.from((post['media'] as List).map((e) => Map<String, dynamic>.from(e as Map))) : <Map<String, dynamic>>[];
        final first = media.isEmpty ? null : media.first;
        return Container(color: MavoColors.violetSoft, child: first == null
          ? Center(child: Padding(padding: const EdgeInsets.all(5), child: Text(post['content']?.toString() ?? '', maxLines: 4, overflow: TextOverflow.ellipsis, textAlign: TextAlign.center, style: const TextStyle(fontSize: 10))))
          : (first['mediaType'] == 'VIDEO'
            ? const Center(child: Icon(Icons.play_circle_outline, size: 34))
            : FutureBuilder<String>(future: MavoApi.mediaUrl(first['id'].toString()), builder: (_, snap) => snap.hasData
              ? Image.network(snap.data!, fit: BoxFit.cover, errorBuilder: (_, __, ___) => const Icon(Icons.broken_image_outlined))
              : const Center(child: CircularProgressIndicator(strokeWidth: 2)))));
      });
  }

  Widget _taggedPostGrid() {
    if (_taggedPosts.isEmpty) return const Padding(padding: EdgeInsets.all(34), child: Column(children: [
      Icon(Icons.person_pin_outlined, size: 40, color: MavoColors.muted),
      SizedBox(height: 8), Text('Belum ada konten yang menandai kamu.', style: TextStyle(fontSize: 12, color: MavoColors.muted)),
    ]));
    return GridView.builder(shrinkWrap: true, physics: const NeverScrollableScrollPhysics(), itemCount: _taggedPosts.length,
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(crossAxisCount: 3, crossAxisSpacing: 3, mainAxisSpacing: 3),
      itemBuilder: (context, index) {
        final post = _taggedPosts[index];
        final media = post['media'] is List ? List<Map<String, dynamic>>.from((post['media'] as List).map((e) => Map<String, dynamic>.from(e as Map))) : <Map<String, dynamic>>[];
        final first = media.isEmpty ? null : media.first;
        return Container(color: MavoColors.violetSoft, child: first == null
          ? Center(child: Padding(padding: const EdgeInsets.all(5), child: Text(post['content']?.toString() ?? '', maxLines: 4, overflow: TextOverflow.ellipsis, textAlign: TextAlign.center, style: const TextStyle(fontSize: 10))))
          : (first['mediaType'] == 'VIDEO' ? const Center(child: Icon(Icons.play_circle_outline, size: 34))
            : FutureBuilder<String>(future: MavoApi.mediaUrl(first['id'].toString()), builder: (_, snap) => snap.hasData
              ? Image.network(snap.data!, fit: BoxFit.cover) : const Center(child: CircularProgressIndicator(strokeWidth: 2)))));
      });
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Profil', style: TextStyle(fontWeight: FontWeight.w900)),
      actions: [
        IconButton(onPressed: _loading || _saving ? null : _shareProfile, icon: const Icon(Icons.share_outlined), tooltip: 'Bagikan profil'),
        IconButton(onPressed: _loading || _saving ? null : _openProfileSettings, icon: const Icon(Icons.settings_outlined), tooltip: 'Pengaturan'),
      ]),
    body: RefreshIndicator(onRefresh: _loadProfile, child: ListView(padding: const EdgeInsets.fromLTRB(16, 8, 16, 30), children: [
      if (_loading || _saving) const LinearProgressIndicator(minHeight: 2),
      if (_error != null) Padding(padding: const EdgeInsets.only(bottom: 10), child: Text('Profil belum bisa dimuat: $_error', style: const TextStyle(color: Colors.redAccent))),
      Row(children: [
        GestureDetector(onTap: _editProfile, child: _avatar()),
        const SizedBox(width: 18),
        _stat((_profile['postsCount'] ?? _posts.length).toString(), 'Postingan', () => setState(() => _tab = 0)),
        _stat((_profile['followers'] ?? 0).toString(), 'Pengikut', () => _showRelations('followers')),
        _stat((_profile['followingCount'] ?? 0).toString(), 'Mengikuti', () => _showRelations('following')),
      ]),
      const SizedBox(height: 14),
      Text(_name, style: const TextStyle(fontSize: 19, fontWeight: FontWeight.w900, color: MavoColors.midnight)),
      if ((_profile['username'] ?? '').toString().isNotEmpty) Padding(padding: const EdgeInsets.only(top: 2), child: Text('@${_profile['username']}', style: const TextStyle(fontSize: 12, color: MavoColors.muted))),
      if (_profile['isPrivate'] == true) const Padding(padding: EdgeInsets.only(top: 4), child: Row(children: [Icon(Icons.lock_outline, size: 13), SizedBox(width: 4), Text('Akun privat', style: TextStyle(fontSize: 11))])),
      if (_profile['creatorVerificationStatus'] == 'VERIFIED') const Padding(padding: EdgeInsets.only(top: 4), child: Row(children: [Icon(Icons.verified, size: 16, color: MavoColors.violet), SizedBox(width: 4), Text('Creator Verified', style: TextStyle(fontSize: 11, color: MavoColors.violet, fontWeight: FontWeight.bold))])),
      if (_location.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 5), child: Row(children: [const Icon(Icons.location_on_outlined, size: 14, color: MavoColors.muted), const SizedBox(width: 3), Text(_location, style: const TextStyle(fontSize: 12, color: MavoColors.muted))])),
      if (_bio.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 7), child: Text(_bio, style: const TextStyle(fontSize: 13, height: 1.4))),
      const SizedBox(height: 12),
      Row(children: [
        Expanded(child: OutlinedButton(onPressed: _editProfile, child: const Text('Edit Profil'))),
        const SizedBox(width: 8),
        Expanded(child: OutlinedButton(onPressed: _openCreatorVerification, child: const Text('Creator Verified'))),
      ]),
      const SizedBox(height: 8),
      OutlinedButton.icon(onPressed: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const ProviderCenterScreen())),
        icon: const Icon(Icons.storefront_outlined), label: const Text('Provider Center')),
      const Divider(height: 28),
      Row(children: [
        _tabButton(Icons.grid_on_rounded, 0, 'Postingan'),
        _tabButton(Icons.video_library_outlined, 1, 'Video'),
        _tabButton(Icons.person_pin_outlined, 2, 'Ditandai'),
      ]),
      const SizedBox(height: 12),
      if (_tab == 0) _postGrid()
      else if (_tab == 1) _postGrid(videoOnly: true)
      else _taggedPostGrid(),
    ])),
  );

  Widget _tabButton(IconData icon, int index, String label) => Expanded(child: InkWell(
    onTap: () => setState(() => _tab = index),
    child: Container(padding: const EdgeInsets.symmetric(vertical: 11),
      decoration: BoxDecoration(border: Border(bottom: BorderSide(color: _tab == index ? MavoColors.violet : const Color(0xFFEDEBF3), width: _tab == index ? 2.5 : 1))),
      child: Column(children: [Icon(icon, color: _tab == index ? MavoColors.violet : MavoColors.muted), const SizedBox(height: 3), Text(label, style: TextStyle(fontSize: 10, color: _tab == index ? MavoColors.violet : MavoColors.muted))])),
  ));
}
