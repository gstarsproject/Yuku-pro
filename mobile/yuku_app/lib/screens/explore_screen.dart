import 'package:flutter/material.dart';
import '../services/mavo_api.dart';
import '../services/yuku_api.dart';
import '../theme/yuku_theme.dart';

class ExploreScreen extends StatefulWidget {
  const ExploreScreen({super.key});
  @override
  State<ExploreScreen> createState() => _ExploreScreenState();
}

class _ExploreScreenState extends State<ExploreScreen> {
  final _search = TextEditingController();
  String _pillar = 'FRIEND';
  bool _loading = false;
  String? _error;
  List<Map<String, dynamic>> _people = [];
  List<Map<String, dynamic>> _services = [];
  List<Map<String, dynamic>> _categories = [];
  String _category = '';
  final Set<String> _following = {};

  @override
  void initState() { super.initState(); _loadCategories(); }

  Future<void> _loadCategories() async {
    try {
      final rows = await YukuApi.categories();
      if (mounted) setState(() => _categories = rows);
    } catch (_) { /* Keep discovery usable even if category loading is temporarily unavailable. */ }
  }
  @override
  void dispose() { _search.dispose(); super.dispose(); }

  Future<void> _searchNow() async {
    final query = _search.text.trim();
    if (query.length < 2) {
      setState(() { _people = []; _services = []; _error = 'Ketik minimal 2 karakter untuk mulai mencari.'; });
      return;
    }
    setState(() { _loading = true; _error = null; });
    try {
      if (_pillar == 'FRIEND') {
        final rows = await MavoApi.searchUsers(query);
        if (!mounted) return;
        setState(() { _people = rows; _services = []; _loading = false; });
      } else {
        final rows = await YukuApi.services(query: query, pillar: _pillar, category: _category);
        if (!mounted) return;
        setState(() { _services = rows; _people = []; _loading = false; });
      }
    } catch (e) {
      if (!mounted) return;
      setState(() { _loading = false; _error = e.toString().replaceFirst('Exception: ', ''); });
    }
  }

  Future<void> _follow(Map<String, dynamic> person) async {
    final id = person['id'].toString();
    if (_following.contains(id)) return;
    setState(() => _following.add(id));
    try {
      await MavoApi.followUser(id);
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Sekarang kamu mengikuti ${person['displayName'] ?? 'pengguna ini'}.')));
    } catch (e) {
      if (mounted) {
        setState(() => _following.remove(id));
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))));
      }
    }
  }

  @override
  Widget build(BuildContext context) => SafeArea(child: Column(children: [
    Padding(padding: const EdgeInsets.fromLTRB(20,20,20,12), child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      const Text('Jelajahi MAVO', style: TextStyle(fontSize:27,fontWeight:FontWeight.w900,color:MavoColors.midnight)),
      const SizedBox(height:4),
      const Text('Temukan teman, pengalaman, dan layanan profesional.',style:TextStyle(color:MavoColors.muted,fontSize:12)),
      const SizedBox(height:16),
      SingleChildScrollView(scrollDirection:Axis.horizontal,child:Row(children:[
        _filter('FRIEND','FRIEND',Icons.people_alt_outlined),
        const SizedBox(width:8),
        _filter('EXPERIENCE','EXPERIENCE',Icons.explore_outlined),
        const SizedBox(width:8),
        _filter('PRO','PRO',Icons.work_outline_rounded),
      ])),
      const SizedBox(height:12),
      TextField(controller:_search,textInputAction:TextInputAction.search,onSubmitted:(_)=>_searchNow(),decoration:InputDecoration(
        hintText:_pillar=='FRIEND'?'Cari nama atau username...':'Cari layanan atau provider...',
        prefixIcon:const Icon(Icons.search,color:MavoColors.violet),
        suffixIcon:IconButton(onPressed:_loading?null:_searchNow,icon:const Icon(Icons.arrow_forward_rounded)),
      )),
      if (_pillar != 'FRIEND' && _categories.any((c) => c['pillar'] == _pillar)) ...[
        const SizedBox(height:10),
        SingleChildScrollView(scrollDirection:Axis.horizontal,child:Row(children:[
          ChoiceChip(label:const Text('Semua'),selected:_category.isEmpty,showCheckmark:false,onSelected:(_){setState(()=>_category='');if(_search.text.trim().length>=2)_searchNow();}),
          ..._categories.where((c)=>c['pillar']==_pillar).map((c)=>Padding(padding:const EdgeInsets.only(left:7),child:ChoiceChip(
            label:Text(c['name']?.toString()??'Kategori'),selected:_category==c['slug'],showCheckmark:false,
            onSelected:(_){setState(()=>_category=_category==c['slug']?'':c['slug']);if(_search.text.trim().length>=2)_searchNow();},
          ))),
        ])),
      ],
    ])),
    Expanded(child:_loading?const Center(child:CircularProgressIndicator()):_error!=null
      ?_message(_error!,_searchNow)
      :_pillar=='FRIEND'?_peopleView():_servicesView()),
  ]));

  Widget _filter(String label,String value,IconData icon)=>ChoiceChip(
    avatar:Icon(icon,size:17,color:_pillar==value?MavoColors.violet:MavoColors.muted),
    label:Text(label),selected:_pillar==value,showCheckmark:false,
    selectedColor:MavoColors.violetSoft,backgroundColor:Colors.white,
    side:BorderSide(color:_pillar==value?MavoColors.violet.withValues(alpha:.25):const Color(0xFFEAE8F0)),
    labelStyle:TextStyle(color:_pillar==value?MavoColors.violet:MavoColors.muted,fontWeight:FontWeight.w800,fontSize:11),
    onSelected:(_){setState(() {_pillar=value;_category='';_error=null;});if(_search.text.trim().length>=2)_searchNow();},
  );

  Widget _peopleView() {
    if (_people.isEmpty) return _empty('Cari teman di MAVO','Masukkan nama atau username untuk menemukan pengguna lain.');
    return RefreshIndicator(onRefresh:_searchNow,child:ListView.separated(
      padding:const EdgeInsets.fromLTRB(18,4,18,24),itemCount:_people.length,
      separatorBuilder:(_,__)=>const SizedBox(height:9),
      itemBuilder:(context,index){
        final person=_people[index];final id=person['id'].toString();final name=person['displayName']?.toString()??'Pengguna MAVO';
        final username=person['username']?.toString();
        return Container(padding:const EdgeInsets.all(13),decoration:BoxDecoration(color:Colors.white,borderRadius:BorderRadius.circular(17),border:Border.all(color:const Color(0xFFEAE8F2))),child:Row(children:[
          CircleAvatar(backgroundColor:MavoColors.violetSoft,child:Text(name.isEmpty?'M':name.characters.first.toUpperCase(),style:const TextStyle(color:MavoColors.violet,fontWeight:FontWeight.w900))),
          const SizedBox(width:11),
          Expanded(child:Column(crossAxisAlignment:CrossAxisAlignment.start,children:[
            Text(name,style:const TextStyle(fontWeight:FontWeight.w800,color:MavoColors.midnight)),
            Text(username==null||username.isEmpty?'Pengguna MAVO':'@$username',style:const TextStyle(fontSize:11,color:MavoColors.muted)),
          ])),
          FilledButton.tonal(onPressed:_following.contains(id)?null:()=>_follow(person),child:Text(_following.contains(id)?'Mengikuti':'Ikuti')),
        ]));
      },
    ));
  }

  Widget _servicesView() {
    if (_services.isEmpty) return _empty(_pillar=='EXPERIENCE'?'Temukan pengalaman':'Temukan layanan profesional',
      _pillar=='EXPERIENCE'?'Cari aktivitas, kelas, dan pengalaman yang tersedia di MAVO.':'Cari provider dan layanan profesional di MAVO.');
    return RefreshIndicator(onRefresh:_searchNow,child:ListView.separated(
      padding:const EdgeInsets.fromLTRB(18,4,18,24),itemCount:_services.length,
      separatorBuilder:(_,__)=>const SizedBox(height:11),
      itemBuilder:(context,index)=>_ServiceCard(item:_services[index]),
    ));
  }

  Widget _empty(String title,String subtitle)=>Center(child:Padding(padding:const EdgeInsets.all(30),child:Column(mainAxisSize:MainAxisSize.min,children:[
    Icon(_pillar=='FRIEND'?Icons.people_outline_rounded:Icons.travel_explore_rounded,size:48,color:MavoColors.violet),
    const SizedBox(height:12),Text(title,style:const TextStyle(fontWeight:FontWeight.w900,color:MavoColors.midnight,fontSize:16)),
    const SizedBox(height:6),Text(subtitle,textAlign:TextAlign.center,style:const TextStyle(color:MavoColors.muted,fontSize:12,height:1.5)),
  ])));

  Widget _message(String message,VoidCallback retry)=>Center(child:Padding(padding:const EdgeInsets.all(28),child:Column(mainAxisSize:MainAxisSize.min,children:[
    const Icon(Icons.search_off_rounded,size:42,color:MavoColors.muted),const SizedBox(height:12),
    Text(message,textAlign:TextAlign.center),const SizedBox(height:12),OutlinedButton(onPressed:retry,child:const Text('Coba lagi')),
  ])));
}

class _ServiceCard extends StatelessWidget {
 final Map<String,dynamic> item;
 const _ServiceCard({required this.item});
 Future<void> _book(BuildContext context) async {
  final supportedMode = item['mode']?.toString() ?? 'BOTH';
  String selectedMode = supportedMode == 'OFFLINE' ? 'OFFLINE' : 'ONLINE';
  final note = TextEditingController();
  final duration = int.tryParse(item['durationMinutes']?.toString() ?? '') ?? (item['priceUnit'] == 'DAY' ? 1440 : 60);
  DateTime selectedDate = DateTime.now().add(const Duration(days: 1));
  TimeOfDay selectedTime = const TimeOfDay(hour: 10, minute: 0);
  final accepted = await showDialog<bool>(
    context: context,
    builder: (dialogContext) => StatefulBuilder(builder: (context, setDialogState) => AlertDialog(
      title: const Text('Ajukan booking'),
      content: SingleChildScrollView(child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(item['title']?.toString() ?? 'Layanan', style: const TextStyle(fontWeight: FontWeight.w800)),
        const SizedBox(height: 12),
        OutlinedButton.icon(
          onPressed: () async {
            final picked = await showDatePicker(context: context, initialDate: selectedDate, firstDate: DateTime.now(), lastDate: DateTime.now().add(const Duration(days: 365)));
            if (picked != null) setDialogState(() => selectedDate = picked);
          },
          icon: const Icon(Icons.calendar_today_outlined),
          label: Text('${selectedDate.day.toString().padLeft(2,'0')}/${selectedDate.month.toString().padLeft(2,'0')}/${selectedDate.year}'),
        ),
        OutlinedButton.icon(
          onPressed: () async {
            final picked = await showTimePicker(context: context, initialTime: selectedTime);
            if (picked != null) setDialogState(() => selectedTime = picked);
          },
          icon: const Icon(Icons.schedule),
          label: Text(selectedTime.format(context)),
        ),
        if (supportedMode == 'BOTH')
          DropdownButtonFormField<String>(
            value: selectedMode,
            decoration: const InputDecoration(labelText: 'Mode layanan'),
            items: const [DropdownMenuItem(value: 'ONLINE', child: Text('Online')), DropdownMenuItem(value: 'OFFLINE', child: Text('Offline'))],
            onChanged: (value) { if (value != null) setDialogState(() => selectedMode = value); },
          ),
        const SizedBox(height: 8),
        Text('Durasi: $duration menit', style: const TextStyle(color: MavoColors.muted, fontSize: 12)),
        TextField(controller: note, maxLength: 500, maxLines: 2, decoration: const InputDecoration(labelText: 'Catatan untuk provider (opsional)')),
      ])),
      actions: [
        TextButton(onPressed: () => Navigator.pop(dialogContext, false), child: const Text('Kembali')),
        FilledButton(onPressed: () => Navigator.pop(dialogContext, true), child: const Text('Kirim booking')),
      ],
    )),
  );
  if (accepted != true || !context.mounted) { note.dispose(); return; }
  final startsAt = DateTime(selectedDate.year, selectedDate.month, selectedDate.day, selectedTime.hour, selectedTime.minute);
  try {
    await MavoApi.createBooking(
      serviceId: item['id'].toString(),
      startsAt: startsAt,
      durationMinutes: duration,
      serviceMode: selectedMode,
      customerNote: note.text,
    );
    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Booking terkirim. Pantau status di menu Booking.')));
  } catch (e) {
    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))));
  } finally { note.dispose(); }
 }

 @override
 Widget build(BuildContext context){
  final price=item['priceAmount']??0;final verified=item['verificationStatus']=='VERIFIED';
  final amount=int.tryParse(price.toString())??0;
  final formatted=amount.toString().replaceAllMapped(RegExp(r'\\B(?=(\\d{3})+(?!\\d))'),(m)=>'.');
  return Container(padding:const EdgeInsets.all(16),decoration:BoxDecoration(color:Colors.white,borderRadius:BorderRadius.circular(20),border:Border.all(color:const Color(0xFFEDEBF3)),boxShadow:[BoxShadow(color:MavoColors.midnight.withValues(alpha:.035),blurRadius:16,offset:const Offset(0,5))]),child:Column(crossAxisAlignment:CrossAxisAlignment.start,children:[
   Row(children:[CircleAvatar(backgroundColor:MavoColors.violetSoft,child:Text((item['providerName']??'M').toString().characters.first.toUpperCase(),style:const TextStyle(color:MavoColors.violet,fontWeight:FontWeight.bold))),const SizedBox(width:10),Expanded(child:Column(crossAxisAlignment:CrossAxisAlignment.start,children:[Text(item['providerName']??'MAVO Provider',style:const TextStyle(fontWeight:FontWeight.bold)),Text(item['categoryName']??'Layanan',style:const TextStyle(fontSize:12,color:MavoColors.muted))])),if(verified)const Icon(Icons.verified,color:MavoColors.violet,size:19)]),
   const SizedBox(height:14),Text(item['title']??'Layanan',style:const TextStyle(fontSize:16,fontWeight:FontWeight.bold)),const SizedBox(height:5),Text(item['description']??'',maxLines:3,overflow:TextOverflow.ellipsis,style:const TextStyle(color:MavoColors.muted)),
   const SizedBox(height:12),Row(children:[Expanded(child:Text('${item['city']??'Online'} · ${item['mode']??'BOTH'}',style:const TextStyle(fontSize:12,color:MavoColors.muted))),Text('Rp $formatted',style:const TextStyle(color:MavoColors.violet,fontWeight:FontWeight.w800))]),
   const SizedBox(height:12),SizedBox(width:double.infinity,child:FilledButton.icon(onPressed:()=>_book(context),icon:const Icon(Icons.calendar_month_outlined),label:const Text('Ajukan booking'))),
  ]));
 }
}
